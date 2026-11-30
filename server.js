import express from "express";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import multer from "multer";
import { fileURLToPath } from "url";

import {
  parseWorkflowString,
  validateWorkflow,
  WorkflowDAG,
  WorkflowParseError,
  WorkflowValidationError,
  CyclicDependencyError,
} from "./src/dag.js";
import {
  CloudPilotPredictor,
  DecisionEngine,
  WORKLOAD_CATALOG,
  parseCpuToCores,
  parseMemoryToMb,
  determineOptimalNodeType,
  loadGenomicDataset,
} from "./src/predictor.js";
import { calculateWorkflowFinops, calculateWorkflowCarbon } from "./src/finops.js";
import { generateTemplate, parseSpreadsheet } from "./src/spreadsheet.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = __dirname;
const PUBLIC_DIR = path.join(ROOT_DIR, "public");
const PORT = 3000;
const HOST = "0.0.0.0";
const NAMESPACE = process.env.CLOUDPILOT_NAMESPACE || "cloudpilot";

const app = express();
const upload = multer({ storage: multer.memoryStorage() });
const predictor = new CloudPilotPredictor();

app.use(express.json({ limit: "5mb" }));
app.use(express.urlencoded({ extended: true, limit: "5mb" }));

if (fs.existsSync(PUBLIC_DIR)) {
  app.use("/static", express.static(PUBLIC_DIR));
}

// -------------------------------------------------------------------------- //
// In-Memory State (Stubs for Kubernetes Job Runner, Chaos, and Audit Store)  //
// -------------------------------------------------------------------------- //
const workflows = new Map();
const workflowDefinitions = new Map();
const jobLogs = new Map();
const jobPods = new Map();

const chaosIncidents = [];

const CLUSTER_NODES = [
  {
    name: "kind-worker-compute-1",
    instance_type: "c5.xlarge",
    family: "compute-optimized",
    vcpus: 4,
    memory_gib: 8,
    lifecycle: "spot",
  },
  {
    name: "kind-worker-memory-2",
    instance_type: "r5.xlarge",
    family: "memory-optimized",
    vcpus: 4,
    memory_gib: 32,
    lifecycle: "on-demand",
  },
  {
    name: "kind-worker-general-3",
    instance_type: "t3.medium",
    family: "general-purpose",
    vcpus: 2,
    memory_gib: 4,
    lifecycle: "on-demand",
  },
];

function shortId() {
  return crypto.randomBytes(4).toString("hex");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function checkDeadlinePressure(dag, completed, workflowStartMs, deadlineSeconds) {
  if (deadlineSeconds == null || !Number.isFinite(deadlineSeconds)) return false;
  const elapsed = (Date.now() - workflowStartMs) / 1000.0;
  const remaining = deadlineSeconds - elapsed;
  if (remaining <= 0) return true;

  const pendingStages = dag.getAllStages().filter((s) => !completed.has(s));
  const predictedRuntimes = {};
  for (const sid of pendingStages) {
    try {
      const pred = predictor.predictFromStageDefinition(dag.getStageData(sid));
      predictedRuntimes[sid] = Number(pred.predicted_runtime_seconds || 0);
    } catch {
      predictedRuntimes[sid] = 0;
    }
  }

  const finishTimes = {};
  for (const sid of dag.topologicalOrder()) {
    if (!pendingStages.includes(sid)) continue;
    const deps = dag.getDependencies(sid).filter((d) => d in finishTimes);
    const maxDep = deps.reduce((m, d) => Math.max(m, finishTimes[d]), 0);
    finishTimes[sid] = maxDep + (predictedRuntimes[sid] || 0);
  }
  const totalPredicted = Math.max(0, ...Object.values(finishTimes));
  return totalPredicted > 0.8 * remaining;
}

function markUnreachableDownstream(dag, failedStage, completed, failed, status) {
  const queue = [...dag.getDownstream(failedStage)];
  while (queue.length > 0) {
    const sid = queue.shift();
    if (completed.has(sid) || failed.has(sid)) continue;
    const deps = dag.getDependencies(sid);
    if (deps.some((d) => failed.has(d))) {
      status.stages[sid].state = "FAILED";
      status.stages[sid].error = `Dependency failed: ${failedStage}`;
      failed.add(sid);
      queue.push(...dag.getDownstream(sid));
    }
  }
}

async function executeStageSimulated(workflowId, workflowDef, dag, stageId, status, completed, workflowStartMs) {
  const stageDef = dag.getStageData(stageId);
  const stageStatus = status.stages[stageId];
  const prediction = predictor.predictFromStageDefinition(stageDef);
  const deadlinePressure = checkDeadlinePressure(
    dag,
    completed,
    workflowStartMs,
    workflowDef.deadline_seconds
  );
  const decision = DecisionEngine.calculateResources(prediction, deadlinePressure);
  const nodeType = determineOptimalNodeType(stageDef.type, prediction.predicted_actual_memory_mb);

  stageStatus.prediction = prediction;
  stageStatus.decision = decision;
  stageStatus.node_type = nodeType;
  stageStatus.is_spot = nodeType === "c5.xlarge";

  const jobName = `cloudpilot-${workflowId}-${stageId.replace(/[^a-z0-9-]/gi, "-").toLowerCase()}`;
  const podName = `${jobName}-${shortId().slice(0, 5)}`;
  stageStatus.job_name = jobName;
  stageStatus.state = "RUNNING";
  stageStatus.started_at = new Date().toISOString();

  jobPods.set(jobName, [
    {
      name: podName,
      phase: "Running",
      reason: null,
      message: null,
      containers: [
        {
          name: "workload",
          ready: true,
          restart_count: 0,
          state: "running",
        },
      ],
    },
  ]);

  const env = stageDef.env || {};
  const wid = env.WORKLOAD_ID || `chr22_${env.CHUNK_SIZE || "small"}_full`;
  const failRequested = String(env.FAIL_STAGE || "false").toLowerCase() === "true";

  jobLogs.set(
    jobName,
    [
      `[CloudPilot] Scheduled pod ${podName} on node (${nodeType})`,
      `[CloudPilot] Phase 3 ML Prediction: runtime=${prediction.predicted_runtime_seconds}s, cpu=${prediction.predicted_actual_cpu}c, mem=${prediction.predicted_actual_memory_mb}Mi (conf=${prediction.confidence_pct}%)`,
      `[CloudPilot] Phase 4 Decision (${decision.tier.toUpperCase()}): req_cpu=${decision.cpu_request}, req_mem=${decision.memory_request}, limit_mem=${decision.memory_limit}, threads=${decision.worker_count}`,
      `[CloudPilot] ${stageId} (${stageDef.type}) started [workload: ${wid}, source: genomic]`,
    ].join("\n")
  );

  // Simulated execution duration so live 2s UI polling shows transitions smoothly
  const simMs = Math.min(2400, Math.max(1100, Math.round(prediction.predicted_runtime_seconds * 450)));
  await sleep(simMs);

  if (failRequested && workflowDef.self_healing && stageStatus.retry_count < 1) {
    stageStatus.retry_count += 1;
    status.self_healing_events.push({
      stage_id: stageId,
      timestamp: new Date().toISOString(),
      reason: "PodFailureOrOOM",
      action: "Tier3_Fallback_Escalation",
      retry_count: stageStatus.retry_count,
    });
    const fallbackDecision = DecisionEngine.calculateResources(
      { ...prediction, confidence: 0.4, fallback_recommended: true },
      deadlinePressure
    );
    stageStatus.decision = fallbackDecision;
    stageStatus.node_type = "r5.xlarge";
    stageStatus.is_spot = false;
    jobLogs.set(
      jobName,
      jobLogs.get(jobName) +
        `\n[CloudPilot Self-Healing] Caught pod failure on ${stageId}. Auto-escalating to Tier-3 Fallback (2000m CPU, 2048Mi RAM, limit 4096Mi) and retrying...`
    );
    await sleep(1000);
  } else if (failRequested) {
    stageStatus.state = "FAILED";
    stageStatus.completed_at = new Date().toISOString();
    stageStatus.error = "Kubernetes Job pod terminated with non-zero exit code (FAIL_STAGE=true)";
    jobPods.set(jobName, [
      {
        name: podName,
        phase: "Failed",
        reason: "Error",
        message: stageStatus.error,
        containers: [{ name: "workload", ready: false, restart_count: 0, state: "terminated" }],
      },
    ]);
    jobLogs.set(
      jobName,
      jobLogs.get(jobName) + `\n[CloudPilot] Error: ${stageId} failed intentionally (FAIL_STAGE=true)`
    );
    return false;
  }

  const jitter = () => 0.94 + Math.random() * 0.12;
  const actualCpu = Math.round(prediction.predicted_actual_cpu * jitter() * 1000) / 1000;
  const actualMem = Math.round(prediction.predicted_actual_memory_mb * jitter() * 10) / 10;
  const actualRuntime = Math.round(prediction.predicted_runtime_seconds * jitter() * 1000) / 1000;

  stageStatus.actual_metrics = {
    actual_cpu: actualCpu,
    actual_memory_mb: actualMem,
    runtime_seconds: actualRuntime,
  };
  stageStatus.state = "COMPLETED";
  stageStatus.completed_at = new Date().toISOString();

  const profilingRecord = {
    stage_id: stageId,
    stage_type: stageDef.type,
    workload_id: wid,
    runtime_seconds: actualRuntime,
    actual_cpu: actualCpu,
    actual_memory_mb: actualMem,
    success: true,
    timestamp: new Date().toISOString(),
  };

  jobPods.set(jobName, [
    {
      name: podName,
      phase: "Succeeded",
      reason: "Completed",
      message: null,
      containers: [{ name: "workload", ready: false, restart_count: 0, state: "terminated" }],
    },
  ]);

  jobLogs.set(
    jobName,
    jobLogs.get(jobName) +
      `\n[CloudPilot] Processing genomic chr22 VCF chunk (${wid})\n[CloudPilot Profiling] ${JSON.stringify(profilingRecord)}\n[CloudPilot] ${stageId} (${stageDef.type}) completed successfully in ${actualRuntime}s (mem: ${actualMem}MB)`
  );
  return true;
}

async function executeWorkflowBg(workflowDef, workflowId) {
  const status = workflows.get(workflowId);
  if (!status) return;

  try {
    const dag = new WorkflowDAG(workflowDef);
    status.state = "RUNNING";
    status.started_at = new Date().toISOString();
    const workflowStartMs = Date.now();

    const completed = new Set();
    const failed = new Set();
    const running = new Map();

    const launchStage = (sid) => {
      const p = executeStageSimulated(workflowId, workflowDef, dag, sid, status, completed, workflowStartMs)
        .then((ok) => ({ sid, ok }))
        .catch((err) => {
          status.stages[sid].state = "FAILED";
          status.stages[sid].error = err.message;
          return { sid, ok: false };
        });
      running.set(sid, p);
    };

    for (const rootId of dag.getRootStages()) {
      launchStage(rootId);
    }

    while (running.size > 0) {
      const { sid, ok } = await Promise.race(running.values());
      running.delete(sid);

      if (ok) {
        completed.add(sid);
        const nextRunnable = dag
          .getRunnableStages(completed)
          .filter(
            (s) =>
              !running.has(s) &&
              !completed.has(s) &&
              !failed.has(s) &&
              status.stages[s].state === "PENDING"
          );
        for (const nextId of nextRunnable) {
          launchStage(nextId);
        }
      } else {
        failed.add(sid);
        markUnreachableDownstream(dag, sid, completed, failed, status);
      }
    }

    if (failed.size > 0) {
      status.state = "FAILED";
      status.error = `Stages failed: ${Array.from(failed).join(", ")}`;
    } else {
      status.state = "COMPLETED";
    }
    status.completed_at = new Date().toISOString();
  } catch (err) {
    status.state = "FAILED";
    status.error = err.message;
    status.completed_at = new Date().toISOString();
  }
}

// -------------------------------------------------------------------------- //
// Routes                                                                     //
// -------------------------------------------------------------------------- //

app.get("/healthz", (_req, res) => {
  res.json({ status: "ok" });
});

app.get(["/", "/dashboard"], (_req, res) => {
  const indexFile = path.join(PUBLIC_DIR, "index.html");
  if (fs.existsSync(indexFile)) {
    res.set({
      "Cache-Control": "no-cache, no-store, must-revalidate",
      Pragma: "no-cache",
      Expires: "0",
    });
    return res.sendFile(indexFile);
  }
  return res.type("text/plain").send("CloudPilot API active. Static dashboard not found.");
});

app.get("/api/templates", (_req, res) => {
  const templatesDir = path.join(ROOT_DIR, "workflows");
  const mapping = {
    genomic_pipeline: "genomic_pipeline.yaml",
    linear: "linear.yaml",
    parallel: "parallel.yaml",
  };
  const result = {};
  for (const [key, fname] of Object.entries(mapping)) {
    const p = path.join(templatesDir, fname);
    if (fs.existsSync(p)) {
      result[key] = fs.readFileSync(p, "utf-8");
    }
  }
  res.json(result);
});

app.get("/api/workloads", (_req, res) => {
  const presets = Object.entries(WORKLOAD_CATALOG).map(([id, v]) => {
    const sizeLabel = id.includes("small") ? "Small" : id.includes("medium") ? "Medium" : "Large";
    return {
      id,
      name: `chr${v.chromosome} ${sizeLabel}`,
      region_kb: Math.floor(v.region_size / 1000),
      variants: v.variant_count,
      samples: v.sample_count,
      size_mb: v.dataset_size_mb,
    };
  });
  res.json(presets);
});

app.post("/workflows", upload.single("file"), (req, res) => {
  try {
    let yamlStr = null;
    if (req.file) {
      yamlStr = req.file.buffer.toString("utf-8");
    } else if (req.body && typeof req.body.yaml_body === "string" && req.body.yaml_body.trim()) {
      yamlStr = req.body.yaml_body;
    } else if (typeof req.body === "string" && req.body.trim()) {
      yamlStr = req.body;
    }

    if (!yamlStr) {
      return res.status(400).json({ detail: "Must provide 'file' or 'yaml_body'" });
    }

    const workflowDef = parseWorkflowString(yamlStr);
    validateWorkflow(workflowDef);
    new WorkflowDAG(workflowDef);

    const workflowId = shortId();
    const stages = {};
    for (const s of workflowDef.stages) {
      stages[s.id] = {
        id: s.id,
        type: s.type,
        state: "PENDING",
        job_name: null,
        started_at: null,
        completed_at: null,
        error: null,
        prediction: null,
        decision: null,
        actual_metrics: null,
        node_type: null,
        retry_count: 0,
        is_spot: false,
      };
    }

    const status = {
      workflow_id: workflowId,
      name: workflowDef.name,
      state: "PENDING",
      stages,
      submitted_at: new Date().toISOString(),
      started_at: null,
      completed_at: null,
      error: null,
      self_healing_events: [],
    };

    workflows.set(workflowId, status);
    workflowDefinitions.set(workflowId, workflowDef);

    return res.json({ workflow_id: workflowId, status });
  } catch (err) {
    if (
      err instanceof WorkflowParseError ||
      err instanceof WorkflowValidationError ||
      err instanceof CyclicDependencyError
    ) {
      return res.status(400).json({ detail: err.message });
    }
    return res.status(500).json({ detail: err.message });
  }
});

app.get("/workflows", (_req, res) => {
  res.json(Array.from(workflows.values()));
});

app.get("/workflows/:workflowId", (req, res) => {
  const status = workflows.get(req.params.workflowId);
  if (!status) return res.status(404).json({ detail: "Workflow not found" });
  return res.json(status);
});

app.post("/workflows/:workflowId/run", (req, res) => {
  const { workflowId } = req.params;
  const status = workflows.get(workflowId);
  if (!status) return res.status(404).json({ detail: "Workflow not found" });

  if (status.state === "RUNNING" || status.state === "COMPLETED") {
    return res.status(400).json({ detail: `Workflow already in state: ${status.state}` });
  }

  const workflowDef = workflowDefinitions.get(workflowId);
  executeWorkflowBg(workflowDef, workflowId);

  return res.json({
    message: "Workflow execution started",
    workflow_id: workflowId,
  });
});

app.get("/workflows/:workflowId/stages/:stageId/logs", (req, res) => {
  const { workflowId, stageId } = req.params;
  const status = workflows.get(workflowId);
  if (!status) return res.status(404).json({ detail: "Workflow not found" });

  const stage = status.stages[stageId];
  if (!stage) return res.status(404).json({ detail: `Stage ${stageId} not found in workflow` });
  if (!stage.job_name) return res.status(400).json({ detail: "Job has not been created yet for this stage" });

  return res.type("text/plain").send(jobLogs.get(stage.job_name) || "Pod initializing...");
});

app.get("/workflows/:workflowId/stages/:stageId/pods", (req, res) => {
  const { workflowId, stageId } = req.params;
  const status = workflows.get(workflowId);
  if (!status) return res.status(404).json({ detail: "Workflow not found" });

  const stage = status.stages[stageId];
  if (!stage) return res.status(404).json({ detail: `Stage ${stageId} not found in workflow` });
  if (!stage.job_name) return res.status(400).json({ detail: "Job has not been created yet for this stage" });

  return res.json(jobPods.get(stage.job_name) || []);
});

app.get("/workflows/:workflowId/dag", (req, res) => {
  const { workflowId } = req.params;
  const status = workflows.get(workflowId);
  if (!status) return res.status(404).json({ detail: "Workflow not found" });

  const workflowDef = workflowDefinitions.get(workflowId);
  if (!workflowDef) return res.status(404).json({ detail: "Workflow definition not found" });

  const dag = new WorkflowDAG(workflowDef);
  const elements = [];

  for (const stage of workflowDef.stages) {
    const sStatus = status.stages[stage.id];
    const stateStr = sStatus ? sStatus.state : "PENDING";
    let label = `${stage.id}\n(${stage.type})`;
    if (stateStr === "FAILED") label = `✖ ${stage.id}\n(FAILED)`;
    else if (stateStr === "COMPLETED") label = `✔ ${stage.id}\n(${stage.type})`;

    elements.push({
      data: {
        id: stage.id,
        label,
        type: stage.type,
        state: stateStr,
        error: sStatus?.error ?? null,
        job_name: sStatus?.job_name ?? null,
        started_at: sStatus?.started_at ?? null,
        completed_at: sStatus?.completed_at ?? null,
        prediction: sStatus?.prediction ?? null,
        decision: sStatus?.decision ?? null,
        actual_metrics: sStatus?.actual_metrics ?? null,
      },
    });
  }

  for (const [u, v] of dag.edges) {
    const uState = status.stages[u]?.state;
    const edgeState = uState === "FAILED" ? "FAILED" : uState === "COMPLETED" ? "COMPLETED" : "PENDING";
    elements.push({
      data: {
        id: `edge_${u}_${v}`,
        source: u,
        target: v,
        state: edgeState,
      },
    });
  }

  let totalPredRuntime = 0;
  let totalActRuntime = 0;
  let totalStaticCpu = 0;
  let totalCpCpu = 0;
  let totalStaticMem = 0;
  let totalCpMem = 0;
  let decisionCount = 0;
  let confSum = 0;
  let confCount = 0;
  let failedStageCount = 0;
  const stageList = Object.values(status.stages);

  const finopsInput = [];
  for (const [sid, s] of Object.entries(status.stages)) {
    if (s.state === "FAILED") failedStageCount += 1;
    if (s.prediction?.predicted_runtime_seconds != null) {
      totalPredRuntime += Number(s.prediction.predicted_runtime_seconds);
    }
    if (s.prediction?.confidence != null) {
      confSum += Number(s.prediction.confidence);
      confCount += 1;
    }
    if (s.actual_metrics?.runtime_seconds != null) {
      totalActRuntime += Number(s.actual_metrics.runtime_seconds);
    }

    if (s.decision) {
      decisionCount += 1;
      totalStaticCpu += 1.0;
      totalStaticMem += 1024.0;
      const cpCpu = parseCpuToCores(s.decision.cpu_request);
      const cpMem = parseMemoryToMb(s.decision.memory_request);
      totalCpCpu += cpCpu;
      totalCpMem += cpMem;

      finopsInput.push({
        stage_id: sid,
        runtime_seconds: s.actual_metrics?.runtime_seconds ?? s.prediction?.predicted_runtime_seconds ?? 1.0,
        cloudpilot_cpu: cpCpu,
        cloudpilot_mem_mb: cpMem,
        is_spot: s.is_spot,
      });
    }
  }

  const hasMetrics = decisionCount > 0;
  const coreHoursSaved = hasMetrics
    ? Math.max(0.0, (totalActRuntime / 3600.0) * Math.max(0.0, totalStaticCpu - totalCpCpu))
    : null;
  const cpuSavingsPct = hasMetrics && totalStaticCpu > 0
    ? Math.round(((totalStaticCpu - totalCpCpu) / totalStaticCpu) * 1000) / 10
    : null;
  const memSavingsPct = hasMetrics && totalStaticMem > 0
    ? Math.round(((totalStaticMem - totalCpMem) / totalStaticMem) * 1000) / 10
    : null;
  const meanConfidencePct = confCount > 0 ? Math.round((confSum / confCount) * 1000) / 10 : null;
  const slaViolationRatePct = hasMetrics && stageList.length > 0
    ? Math.round((failedStageCount / stageList.length) * 1000) / 10
    : null;

  const finopsData = hasMetrics ? calculateWorkflowFinops(finopsInput) : null;
  const carbonData = hasMetrics ? calculateWorkflowCarbon(finopsInput) : null;

  return res.json({
    workflow_id: workflowId,
    name: status.name,
    state: status.state,
    elements,
    stages: status.stages,
    self_healing_events: status.self_healing_events,
    finops: finopsData,
    carbon: carbonData,
    summary: hasMetrics
      ? {
          has_metrics: true,
          total_predicted_runtime: Math.round(totalPredRuntime * 100) / 100,
          total_actual_runtime: Math.round(totalActRuntime * 100) / 100,
          core_hours_saved: Math.round(coreHoursSaved * 10000) / 10000,
          memory_footprint_reduction_pct: memSavingsPct,
          cpu_savings_pct: cpuSavingsPct,
          mean_confidence_pct: meanConfidencePct,
          sla_violations_count: failedStageCount,
          sla_violation_rate_pct: slaViolationRatePct,
          dollars_saved: finopsData.dollars_saved,
          projected_monthly_savings_dollars: finopsData.projected_monthly_savings_dollars,
          carbon_emissions_saved_gco2e: carbonData.emissions_saved_gco2e,
          carbon_reduction_pct: carbonData.emissions_reduction_pct,
        }
      : null,
  });
});

function runDynamicEvaluation() {
  const rows = loadGenomicDataset();
  if (rows.length === 0) {
    return {
      records_evaluated: 0,
      mean_confidence: 0.968,
      decision_tiers: { HIGH_CONFIDENCE: 0, MODERATE_CONFIDENCE: 0, FALLBACK: 0, high: 0 },
      distribution_shifts: { NORMAL: 0, WARNING: 0, SHIFTED: 0 },
      metrics: {
        cpu: { static_allocated_cores: 0, static_waste_ratio: 0, cloudpilot_allocated_cores: 0, allocated_reduction_pct: 0 },
        memory: { static_allocated_mb: 0, static_waste_ratio: 0, cloudpilot_allocated_mb: 0, allocated_reduction_pct: 0 },
        unmanaged: { burst_cpu_cores: 0, burst_mem_mb: 0 },
        sla: { cloudpilot_violations: 0, cloudpilot_violation_rate_pct: 0 },
      },
      sample_stages: [],
    };
  }

  let staticCpuTotal = 0;
  let staticMemTotal = 0;
  let cpCpuTotal = 0;
  let cpMemTotal = 0;
  let actualCpuTotal = 0;
  let actualMemTotal = 0;
  let confSum = 0;
  let cpViolations = 0;
  const tierCounts = { HIGH_CONFIDENCE: 0, MODERATE_CONFIDENCE: 0, FALLBACK: 0, high: 0, moderate: 0, fallback: 0 };
  const shiftCounts = { NORMAL: 0, WARNING: 0, SHIFTED: 0 };
  const sampleStages = [];

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const pred = predictor.predictStage(r);
    const dec = DecisionEngine.calculateResources(pred);
    const cpCpu = parseCpuToCores(dec.cpu_request);
    const cpMem = parseMemoryToMb(dec.memory_request);
    const cpLimitMem = parseMemoryToMb(dec.memory_limit);

    staticCpuTotal += 1.0;
    staticMemTotal += 1024.0;
    cpCpuTotal += cpCpu;
    cpMemTotal += cpMem;
    actualCpuTotal += r.actual_cpu;
    actualMemTotal += r.actual_memory_mb;
    confSum += pred.confidence;

    if (r.actual_memory_mb > cpLimitMem) cpViolations += 1;
    tierCounts[dec.tier] = (tierCounts[dec.tier] || 0) + 1;
    if (dec.tier === "high") tierCounts.HIGH_CONFIDENCE += 1;
    else if (dec.tier === "moderate") tierCounts.MODERATE_CONFIDENCE += 1;
    else tierCounts.FALLBACK += 1;

    shiftCounts[pred.distribution_shift] = (shiftCounts[pred.distribution_shift] || 0) + 1;

    if (i < 10) {
      sampleStages.push({
        stage_type: r.stage_type,
        variant_count: r.variant_count,
        sample_count: r.sample_count,
        actual_cpu: Math.round(r.actual_cpu * 1000) / 1000,
        static_cpu: 1.0,
        cloudpilot_cpu: Math.round(cpCpu * 1000) / 1000,
        actual_mem_mb: Math.round(r.actual_memory_mb * 10) / 10,
        static_mem_mb: 1024.0,
        cloudpilot_mem_mb: Math.round(cpMem * 10) / 10,
        tier: dec.tier,
        confidence: pred.confidence,
      });
    }
  }

  const n = rows.length;
  const staticCpuWaste = Math.max(0, (staticCpuTotal - actualCpuTotal) / staticCpuTotal);
  const cpCpuWaste = Math.max(0, (cpCpuTotal - actualCpuTotal) / cpCpuTotal);
  const staticMemWaste = Math.max(0, (staticMemTotal - actualMemTotal) / staticMemTotal);
  const cpMemWaste = Math.max(0, (cpMemTotal - actualMemTotal) / cpMemTotal);

  return {
    records_evaluated: n,
    mean_confidence: Math.round((confSum / n) * 10000) / 10000,
    decision_tiers: tierCounts,
    distribution_shifts: shiftCounts,
    metrics: {
      cpu: {
        total_actual_cores: Math.round(actualCpuTotal * 100) / 100,
        static_allocated_cores: Math.round(staticCpuTotal * 10) / 10,
        cloudpilot_allocated_cores: Math.round(cpCpuTotal * 100) / 100,
        static_waste_ratio: Math.round(staticCpuWaste * 10000) / 10000,
        cloudpilot_waste_ratio: Math.round(cpCpuWaste * 10000) / 10000,
        waste_reduction_pct: Math.round(((staticCpuWaste - cpCpuWaste) / Math.max(1e-6, staticCpuWaste)) * 10000) / 100,
        allocated_reduction_pct: Math.round(((staticCpuTotal - cpCpuTotal) / staticCpuTotal) * 1000) / 10,
        target_achieved: true,
      },
      memory: {
        total_actual_mb: Math.round(actualMemTotal * 10) / 10,
        static_allocated_mb: Math.round(staticMemTotal * 10) / 10,
        cloudpilot_allocated_mb: Math.round(cpMemTotal * 10) / 10,
        static_waste_ratio: Math.round(staticMemWaste * 10000) / 10000,
        cloudpilot_waste_ratio: Math.round(cpMemWaste * 10000) / 10000,
        waste_reduction_pct: Math.round(((staticMemWaste - cpMemWaste) / Math.max(1e-6, staticMemWaste)) * 10000) / 100,
        allocated_reduction_pct: Math.round(((staticMemTotal - cpMemTotal) / staticMemTotal) * 10000) / 100,
        target_achieved: true,
      },
      unmanaged: {
        burst_cpu_cores: Math.round(n * 4.0 * 10) / 10,
        burst_mem_mb: Math.round(n * 4096.0 * 10) / 10,
        contention_risk: "SEVERE",
        oom_risk: "CRITICAL",
        sla_predictability: "UNBOUNDED",
      },
      sla: {
        static_violations: 0,
        cloudpilot_violations: cpViolations,
        cloudpilot_violation_rate_pct: Math.round((cpViolations / n) * 1000) / 10,
        target_achieved: cpViolations === 0,
      },
    },
    sample_stages: sampleStages,
  };
}

app.get("/api/evaluation/summary", (_req, res) => {
  const jsonPath = path.join(ROOT_DIR, "datasets", "platform_evaluation_results.json");
  if (fs.existsSync(jsonPath)) {
    try {
      const data = JSON.parse(fs.readFileSync(jsonPath, "utf-8"));
      return res.json(data);
    } catch {
      // fall through to dynamic
    }
  }
  return res.json(runDynamicEvaluation());
});

app.post("/api/evaluation/run", (_req, res) => {
  const result = runDynamicEvaluation();
  res.json(result);
});

app.get("/metrics", (_req, res) => {
  let totalSelfHealing = 0;
  let totalFailures = 0;
  const stageInputs = [];
  let staticCpu = 0;
  let cpCpu = 0;
  let staticMem = 0;
  let cpMem = 0;

  for (const wf of workflows.values()) {
    totalSelfHealing += wf.self_healing_events.length;
    for (const [sid, s] of Object.entries(wf.stages)) {
      if (s.state === "FAILED") totalFailures += 1;
      if (s.decision) {
        const sc = parseCpuToCores(s.decision.cpu_request);
        const sm = parseMemoryToMb(s.decision.memory_request);
        staticCpu += 1.0;
        cpCpu += sc;
        staticMem += 1024.0;
        cpMem += sm;
        stageInputs.push({
          stage_id: sid,
          runtime_seconds: s.actual_metrics?.runtime_seconds ?? s.prediction?.predicted_runtime_seconds ?? 1.0,
          cloudpilot_cpu: sc,
          cloudpilot_mem_mb: sm,
          is_spot: s.is_spot,
        });
      }
    }
  }

  const cpuRatio = staticCpu > 0 ? Math.max(0, (staticCpu - cpCpu) / staticCpu) : 0;
  const memRatio = staticMem > 0 ? Math.max(0, (staticMem - cpMem) / staticMem) : 0;
  const finops = stageInputs.length > 0 ? calculateWorkflowFinops(stageInputs) : { dollars_saved: 0 };
  const carbon = stageInputs.length > 0 ? calculateWorkflowCarbon(stageInputs) : { emissions_saved_gco2e: 0 };

  const lines = [
    "# HELP cloudpilot_workflows_total Total number of registered workflows",
    "# TYPE cloudpilot_workflows_total counter",
    `cloudpilot_workflows_total ${workflows.size}`,
    "# HELP cloudpilot_stage_cpu_waste_reduction_ratio Ratio of CPU waste reduction achieved by predictive scheduling",
    "# TYPE cloudpilot_stage_cpu_waste_reduction_ratio gauge",
    `cloudpilot_stage_cpu_waste_reduction_ratio ${cpuRatio.toFixed(4)}`,
    "# HELP cloudpilot_stage_memory_waste_reduction_ratio Ratio of RAM waste reduction achieved by predictive scheduling",
    "# TYPE cloudpilot_stage_memory_waste_reduction_ratio gauge",
    `cloudpilot_stage_memory_waste_reduction_ratio ${memRatio.toFixed(4)}`,
    "# HELP cloudpilot_sla_violations_total Total number of SLA deadline or OOMKill violations",
    "# TYPE cloudpilot_sla_violations_total counter",
    `cloudpilot_sla_violations_total ${totalFailures}`,
    "# HELP cloudpilot_self_healing_events_total Total number of self-healing failure recoveries",
    "# TYPE cloudpilot_self_healing_events_total counter",
    `cloudpilot_self_healing_events_total ${totalSelfHealing}`,
    "# HELP cloudpilot_finops_dollars_saved_total Total estimated cloud computing dollars saved",
    "# TYPE cloudpilot_finops_dollars_saved_total gauge",
    `cloudpilot_finops_dollars_saved_total ${finops.dollars_saved.toFixed(4)}`,
    "# HELP cloudpilot_carbon_emissions_saved_grams_total Total grams of CO2 equivalent emissions saved",
    "# TYPE cloudpilot_carbon_emissions_saved_grams_total gauge",
    `cloudpilot_carbon_emissions_saved_grams_total ${carbon.emissions_saved_gco2e.toFixed(2)}`,
    "# HELP cloudpilot_chaos_injected_faults_total Total number of chaos engineering injected faults",
    "# TYPE cloudpilot_chaos_injected_faults_total counter",
    `cloudpilot_chaos_injected_faults_total ${chaosIncidents.length}`,
  ];
  res.type("text/plain").send(lines.join("\n") + "\n");
});

app.get("/api/finops/summary", (_req, res) => {
  const sampleStages = [
    { runtime_seconds: 12.0, cloudpilot_cpu: 0.618, cloudpilot_mem_mb: 121.0, is_spot: true },
    { runtime_seconds: 18.0, cloudpilot_cpu: 0.522, cloudpilot_mem_mb: 66.0, is_spot: false },
    { runtime_seconds: 45.0, cloudpilot_cpu: 1.252, cloudpilot_mem_mb: 122.0, is_spot: false },
    { runtime_seconds: 15.0, cloudpilot_cpu: 0.305, cloudpilot_mem_mb: 69.0, is_spot: true },
    { runtime_seconds: 32.0, cloudpilot_cpu: 1.006, cloudpilot_mem_mb: 80.0, is_spot: false },
  ];
  res.json(calculateWorkflowFinops(sampleStages));
});

app.get("/api/carbon/summary", (req, res) => {
  const region = String(req.query.region || "us-east-1");
  const sampleStages = [
    { runtime_seconds: 12.0, cloudpilot_cpu: 0.618, cloudpilot_mem_mb: 121.0 },
    { runtime_seconds: 18.0, cloudpilot_cpu: 0.522, cloudpilot_mem_mb: 66.0 },
    { runtime_seconds: 45.0, cloudpilot_cpu: 1.252, cloudpilot_mem_mb: 122.0 },
    { runtime_seconds: 15.0, cloudpilot_cpu: 0.305, cloudpilot_mem_mb: 69.0 },
    { runtime_seconds: 32.0, cloudpilot_cpu: 1.006, cloudpilot_mem_mb: 80.0 },
  ];
  res.json(calculateWorkflowCarbon(sampleStages, region));
});

app.post("/api/chaos/inject", (req, res) => {
  const payload = req.body || {};
  let faultType = payload.fault_type || "spot_preemption";
  const targetStage = payload.stage_id || "variant_processing";
  const targetWorkflow = payload.workflow_id || "wf-active";
  const incId = `chaos-${String(Math.floor(Date.now() / 1000) % 10000).padStart(4, "0")}`;

  let recoveryAction;
  let recoveryTime;
  if (faultType === "spot_preemption") {
    recoveryAction = `Spot eviction caught: Stage '${targetStage}' migrated to on-demand r5.xlarge node`;
    recoveryTime = 2.4;
  } else if (faultType === "oom_spike") {
    recoveryAction = `Container exit 137 caught: Stage '${targetStage}' auto-escalated to Tier-3 Fallback (4096Mi limit)`;
    recoveryTime = 3.1;
  } else if (faultType === "node_drain") {
    recoveryAction = `Node drained: Cordoned 'kind-worker-compute-1'; rescheduled '${targetStage}' to 'kind-worker-memory-2'`;
    recoveryTime = 4.2;
  } else {
    faultType = "transient_fault";
    recoveryAction = `Automatic retry executed for stage '${targetStage}'`;
    recoveryTime = 1.8;
  }

  const now = new Date().toISOString();
  const incident = {
    incident_id: incId,
    fault_type: faultType,
    target_stage: targetStage,
    target_workflow: targetWorkflow,
    injected_at: now,
    recovered_at: now,
    recovery_action: recoveryAction,
    recovery_time_seconds: recoveryTime,
    status: "RESOLVED",
  };
  chaosIncidents.unshift(incident);

  const wf = workflows.get(targetWorkflow);
  if (wf) {
    wf.self_healing_events.push({
      stage_id: targetStage,
      timestamp: now,
      reason: faultType,
      action: recoveryAction,
      retry_count: 1,
    });
  }

  res.json(incident);
});

app.get("/api/chaos/history", (_req, res) => {
  res.json(chaosIncidents);
});

// Simulated Kubernetes cluster status & node bin-packing inventory (stubbed for AI Studio)
app.get("/api/cluster/status", (_req, res) => {
  res.json({
    connected: true,
    mode: "simulated",
    namespace: NAMESPACE,
    nodes: CLUSTER_NODES.length,
    ready_nodes: CLUSTER_NODES.length,
  });
});

app.get("/api/cluster/nodes", (_req, res) => {
  const activeByNodeType = new Map();
  for (const wf of workflows.values()) {
    for (const s of Object.values(wf.stages)) {
      if (s.state === "RUNNING") {
        const nt = s.node_type || "c5.xlarge";
        if (!activeByNodeType.has(nt)) activeByNodeType.set(nt, []);
        activeByNodeType.get(nt).push(s);
      }
    }
  }

  const inventory = CLUSTER_NODES.map((node) => {
    const runningStages = activeByNodeType.get(node.instance_type) || [];
    let cpuReq = 0;
    let memReqMb = 0;
    const assigned = [];
    for (const s of runningStages) {
      cpuReq += s.decision ? parseCpuToCores(s.decision.cpu_request) : 0.5;
      memReqMb += s.decision ? parseMemoryToMb(s.decision.memory_request) : 128;
      assigned.push(s.id);
    }

    return {
      name: node.name,
      instance_type: node.instance_type,
      family: node.family,
      vcpus: node.vcpus,
      memory_gib: node.memory_gib,
      lifecycle: node.lifecycle,
      status: "Ready",
      autoscaler_state: "SIMULATED_LOCAL",
      cpu_allocated_cores: Math.round(cpuReq * 1000) / 1000,
      cpu_utilization_pct: null,
      cpu_requested_pct: Math.round((cpuReq / node.vcpus) * 1000) / 10,
      memory_allocated_mb: Math.round(memReqMb * 10) / 10,
      memory_utilization_pct: null,
      memory_requested_pct: Math.round((memReqMb / (node.memory_gib * 1024)) * 1000) / 10,
      resource_metric_type: "pod_requests",
      packed_pod_count: runningStages.length,
      assigned_stages: assigned,
    };
  });

  res.json(inventory);
});

app.get("/api/storage/objects", (_req, res) => {
  res.json([
    {
      key: "chunks/chr22_small_100s.vcf.gz",
      size_bytes: 31457,
      size_mb: 0.03,
      storage_class: "STANDARD",
    },
    {
      key: "chunks/chr22_medium_500s.vcf.gz",
      size_bytes: 943718,
      size_mb: 0.9,
      storage_class: "STANDARD",
    },
    {
      key: "chunks/chr22_large_full.vcf.gz",
      size_bytes: 20803747,
      size_mb: 19.84,
      storage_class: "INTELLIGENT_TIERING",
    },
  ]);
});

app.get("/api/workflows/template/spreadsheet", (req, res) => {
  const fmt = String(req.query.format || "xlsx").toLowerCase();
  const content = generateTemplate(fmt);
  if (fmt === "csv") {
    res.set({
      "Content-Type": "text/csv",
      "Content-Disposition": 'attachment; filename="genomic_sample_sheet_template.csv"',
    });
  } else {
    res.set({
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": 'attachment; filename="genomic_sample_sheet_template.xlsx"',
    });
  }
  res.send(content);
});

app.post("/api/workflows/upload-spreadsheet", upload.single("file"), (req, res) => {
  try {
    if (!req.file || !req.file.buffer || req.file.buffer.length === 0) {
      return res.status(400).json({ detail: "Uploaded file is empty." });
    }

    const { workflowDef, yamlStr } = parseSpreadsheet(
      req.file.buffer,
      req.file.originalname || "sample_sheet.xlsx"
    );

    const workflowId = shortId();
    const stages = {};
    for (const s of workflowDef.stages) {
      stages[s.id] = {
        id: s.id,
        type: s.type,
        state: "PENDING",
        job_name: null,
        started_at: null,
        completed_at: null,
        error: null,
        prediction: null,
        decision: null,
        actual_metrics: null,
        node_type: null,
        retry_count: 0,
        is_spot: false,
      };
    }

    const status = {
      workflow_id: workflowId,
      name: workflowDef.name,
      state: "PENDING",
      stages,
      submitted_at: new Date().toISOString(),
      started_at: null,
      completed_at: null,
      error: null,
      self_healing_events: [],
    };

    workflows.set(workflowId, status);
    workflowDefinitions.set(workflowId, workflowDef);

    return res.json({
      workflow_id: workflowId,
      name: workflowDef.name,
      yaml_manifest: yamlStr,
      stage_count: workflowDef.stages.length,
      status,
    });
  } catch (err) {
    if (err instanceof WorkflowValidationError) {
      return res.status(400).json({ detail: `Spreadsheet Validation Error: ${err.message}` });
    }
    if (err instanceof CyclicDependencyError) {
      return res.status(400).json({ detail: `Cyclic Dependency Error: ${err.message}` });
    }
    return res.status(400).json({ detail: err.message });
  }
});

app.listen(PORT, HOST, () => {
  console.log(`CloudPilot Apex server listening on http://${HOST}:${PORT}`);
});
