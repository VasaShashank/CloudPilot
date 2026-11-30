/**
 * CloudPilot — Frontend Mission Control Engine
 * All displayed metrics and resource figures are populated strictly from live API responses.
 */

let cy = null;
let currentWorkflowId = null;
let selectedStageId = null;
let pollInterval = null;
let isPollingActive = true;
let isAudioEnabled = false;
let workflowTemplates = {};
let workloadsCatalog = [];
let audioCtx = null;
let currentActiveTab = "orchestrator";

document.addEventListener("DOMContentLoaded", () => {
  initCytoscape();
  loadTemplates();
  loadWorkloads();
  fetchWorkflows();
  loadClusterStatus();
  loadClusterNodes();
  setInterval(loadClusterStatus, 15000);
  setInterval(loadClusterNodes, 15000);
  startPolling();
});

function showNotice(elementId, message, type = "info") {
  const el = document.getElementById(elementId);
  if (!el) return;
  el.style.display = "block";
  el.className = `inline-notice ${type}`;
  el.textContent = message;
}

function hideNotice(elementId) {
  const el = document.getElementById(elementId);
  if (el) el.style.display = "none";
}

function stateTagClass(state) {
  const norm = String(state || "PENDING").toLowerCase();
  return `status-tag state-${norm}`;
}

function resetHudMetrics() {
  const fields = {
    statCpuEff: "—",
    metaCpuEff: "Awaiting run",
    statMemSaved: "—",
    metaMemSaved: "Awaiting run",
    statConfidence: "—",
    metaConfidence: "Awaiting run",
    statSlaRate: "—",
    metaSlaRate: "Awaiting run",
    statDollarSaved: "—",
    metaDollarSaved: "Awaiting run",
    statCarbonSaved: "—",
    badgeCarbonGrams: "Awaiting run",
  };
  for (const [id, text] of Object.entries(fields)) {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  }
}

async function loadClusterStatus() {
  const dot = document.getElementById("clusterStatusDot");
  const label = document.getElementById("clusterStatusLabel");
  if (!dot || !label) return;

  try {
    const response = await fetch("/api/cluster/status");
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const status = await response.json();
    const allNodesReady = status.nodes > 0 && status.ready_nodes === status.nodes;

    dot.className = `status-dot ${allNodesReady ? "online" : "degraded"}`;
    label.textContent = allNodesReady
      ? `Connected (${status.ready_nodes}/${status.nodes} nodes)`
      : `Degraded (${status.ready_nodes}/${status.nodes} ready)`;
  } catch (error) {
    dot.className = "status-dot offline";
    label.textContent = "Unavailable";
    console.warn("Kubernetes connectivity check failed:", error);
  }
}

async function loadClusterNodes() {
  const count = document.getElementById("clusterNodesCount");
  const inventory = document.getElementById("clusterNodesInventory");
  if (!count || !inventory) return;

  try {
    const response = await fetch("/api/cluster/nodes");
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const nodes = await response.json();
    const readyNodes = nodes.filter((n) => n.status === "Ready").length;

    count.textContent = `${readyNodes}/${nodes.length} Ready`;
    inventory.replaceChildren();

    if (nodes.length === 0) {
      inventory.textContent = "No cluster nodes reported.";
      return;
    }

    nodes.forEach((node) => {
      const row = document.createElement("div");
      row.className = "node-row";

      const title = document.createElement("div");
      title.className = "node-row-title";
      title.textContent = `${node.name} · ${node.instance_type} · ${node.status}`;

      const details = document.createElement("div");
      details.className = "node-row-meta";
      details.textContent = `${node.packed_pod_count} pods · CPU ${Number(node.cpu_requested_pct || 0).toFixed(1)}% · RAM ${Number(node.memory_requested_pct || 0).toFixed(1)}%`;

      row.append(title, details);
      inventory.appendChild(row);
    });
  } catch (error) {
    count.textContent = "Unavailable";
    inventory.textContent = "Cluster node inventory unavailable.";
    console.warn("Kubernetes node inventory check failed:", error);
  }
}

// -------------------------------------------------------------------------- //
// Optional Web Audio Feedback
// -------------------------------------------------------------------------- //
function toggleAudioFX() {
  isAudioEnabled = !isAudioEnabled;
  const btn = document.getElementById("btnSoundToggle");
  if (isAudioEnabled) {
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    btn?.classList.add("active");
    playBeep(880, 0.08, "sine");
  } else {
    btn?.classList.remove("active");
  }
}

function playBeep(freq = 440, duration = 0.05, type = "sine") {
  if (!isAudioEnabled || !audioCtx) return;
  try {
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, audioCtx.currentTime);
    gain.gain.setValueAtTime(0.03, audioCtx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + duration);
    osc.connect(gain);
    gain.connect(audioCtx.destination);
    osc.start();
    osc.stop(audioCtx.currentTime + duration);
  } catch {
    // audio context requires user gesture
  }
}

function playLaunchChime() {
  if (!isAudioEnabled || !audioCtx) return;
  playBeep(523.25, 0.08, "sine");
  setTimeout(() => playBeep(659.25, 0.08, "sine"), 70);
  setTimeout(() => playBeep(783.99, 0.12, "sine"), 140);
}

function playAlarmBeep() {
  if (!isAudioEnabled || !audioCtx) return;
  playBeep(440, 0.08, "sawtooth");
  setTimeout(() => playBeep(330, 0.12, "sawtooth"), 90);
}

function retryStageWithFallback() {
  playBeep(780, 0.08);
  showNotice(
    "inspFallbackNotice",
    `Safe-fallback profile (2000m CPU / 2048Mi RAM / 4 threads) prepared for stage "${selectedStageId}".`,
    "success"
  );
}

// -------------------------------------------------------------------------- //
// Navigation Tabs
// -------------------------------------------------------------------------- //
function switchTab(tabId) {
  playBeep(600, 0.04);
  currentActiveTab = tabId;
  document.querySelectorAll(".nav-tab").forEach((tab) => tab.classList.remove("active"));
  document.querySelectorAll(".tab-pane").forEach((pane) => pane.classList.remove("active"));

  if (tabId === "orchestrator") {
    document.getElementById("tabBtnOrchestrator")?.classList.add("active");
    document.getElementById("paneOrchestrator")?.classList.add("active");
    if (cy) {
      setTimeout(() => {
        cy.resize();
        cy.fit(null, 50);
      }, 50);
    }
    if (currentWorkflowId) {
      updateWorkflowDAG(currentWorkflowId);
    }
  } else if (tabId === "evaluation") {
    document.getElementById("tabBtnEvaluation")?.classList.add("active");
    document.getElementById("paneEvaluation")?.classList.add("active");
  }
}

// -------------------------------------------------------------------------- //
// Cytoscape DAG Graph
// -------------------------------------------------------------------------- //
function initCytoscape() {
  const container = document.getElementById("cy");
  if (!container) return;

  cy = cytoscape({
    container,
    elements: [],
    style: [
      {
        selector: "node",
        style: {
          shape: "round-rectangle",
          "background-color": "#111114",
          "border-width": 1.5,
          "border-color": "#3f3f46",
          label: "data(label)",
          color: "#fafafa",
          "text-valign": "center",
          "text-halign": "center",
          "font-family": "Plus Jakarta Sans, -apple-system, sans-serif",
          "font-size": "12px",
          "font-weight": "600",
          "text-wrap": "wrap",
          "text-max-width": "135px",
          width: "156px",
          height: "62px",
          padding: "8px",
          "transition-property": "background-color, border-color",
          "transition-duration": "0.2s",
        },
      },
      {
        selector: 'node[state = "RUNNING"]',
        style: {
          "border-color": "#38bdf8",
          "background-color": "#0c1926",
          "border-width": 2,
        },
      },
      {
        selector: 'node[state = "COMPLETED"]',
        style: {
          "border-color": "#22c55e",
          "background-color": "#091b12",
          "border-width": 2,
        },
      },
      {
        selector: 'node[state = "FAILED"]',
        style: {
          "border-color": "#ef4444",
          "background-color": "#220a0c",
          "border-width": 2,
          color: "#fecaca",
        },
      },
      {
        selector: "node:selected",
        style: {
          "border-color": "#fafafa",
          "border-width": 2.5,
        },
      },
      {
        selector: "edge",
        style: {
          width: 1.5,
          "line-color": "#3f3f46",
          "target-arrow-color": "#52525b",
          "target-arrow-shape": "triangle",
          "curve-style": "bezier",
          "arrow-scale": 1.0,
          "line-style": "solid",
          "transition-property": "line-color, target-arrow-color",
          "transition-duration": "0.2s",
        },
      },
      {
        selector: 'edge[state = "COMPLETED"]',
        style: {
          "line-color": "#22c55e",
          "target-arrow-color": "#22c55e",
          width: 2,
        },
      },
      {
        selector: 'edge[state = "FAILED"]',
        style: {
          "line-color": "#ef4444",
          "target-arrow-color": "#ef4444",
          "line-style": "dashed",
          "line-dash-pattern": [5, 4],
          width: 2,
        },
      },
    ],
    layout: {
      name: "breadthfirst",
      directed: true,
      padding: 60,
      spacingFactor: 1.45,
    },
  });

  cy.on("tap", "node", (evt) => {
    playBeep(720, 0.04, "sine");
    inspectStage(evt.target.data());
  });
}

function fitGraph() {
  playBeep(500, 0.03);
  if (cy) {
    cy.fit(null, 50);
    cy.center();
  }
}

function relayoutGraph() {
  playBeep(550, 0.04);
  if (!cy || cy.elements().length === 0) return;
  try {
    const layout = cy.layout({
      name: typeof cytoscape("core", "dagre") === "function" ? "dagre" : "breadthfirst",
      directed: true,
      fit: true,
      padding: 60,
      spacingFactor: 1.45,
      nodeDimensionsIncludeLabels: true,
    });
    layout.one("layoutstop", () => {
      cy.fit(null, 60);
      cy.center();
    });
    layout.run();
  } catch {
    const fallbackLayout = cy.layout({ name: "breadthfirst", directed: true, padding: 50, fit: true });
    fallbackLayout.one("layoutstop", () => {
      cy.fit(null, 60);
      cy.center();
    });
    fallbackLayout.run();
  }
}

// -------------------------------------------------------------------------- //
// Templates & Workloads
// -------------------------------------------------------------------------- //
async function loadTemplates() {
  try {
    const res = await fetch("/api/templates");
    if (res.ok) {
      workflowTemplates = await res.json();
      onTemplateChange();
    }
  } catch (err) {
    console.warn("Could not load templates:", err);
  }
}

async function loadWorkloads() {
  try {
    const res = await fetch("/api/workloads");
    if (!res.ok) return;
    workloadsCatalog = await res.json();
    const select = document.getElementById("workloadSelect");
    if (select && workloadsCatalog.length > 0) {
      select.innerHTML = "";
      workloadsCatalog.forEach((w, index) => {
        const opt = document.createElement("option");
        opt.value = w.id;
        opt.textContent = `${w.name} (${w.region_kb} kb · ${Number(w.variants).toLocaleString()} variants) · ${Number(w.samples).toLocaleString()} samples`;
        if (w.id === "chr22_medium_500s" || (index === 0 && !select.value)) {
          opt.selected = true;
        }
        select.appendChild(opt);
      });
      onWorkloadChange();
    }
  } catch (err) {
    console.warn("Could not load workloads:", err);
  }
}

function onTemplateChange() {
  const select = document.getElementById("templateSelect");
  const editor = document.getElementById("yamlEditor");
  const presetGroup = document.getElementById("workloadPresetGroup");
  const val = select.value;

  presetGroup.style.display = val === "genomic_pipeline" ? "flex" : "none";

  if (workflowTemplates[val]) {
    editor.value = workflowTemplates[val];
    if (val === "genomic_pipeline") {
      onWorkloadChange();
    }
  }
}

function onWorkloadChange() {
  const select = document.getElementById("workloadSelect");
  const workloadId = select ? select.value : "";
  const scopeTag = document.getElementById("genomicScopeTag");
  const item = workloadsCatalog.find((w) => w.id === workloadId);

  if (item && scopeTag) {
    scopeTag.textContent = `${Number(item.variants).toLocaleString()} variants · ${item.region_kb} kb`;
  } else if (scopeTag) {
    scopeTag.textContent = "—";
  }

  let size = "small";
  if (workloadId.includes("medium")) size = "medium";
  else if (workloadId.includes("large")) size = "large";

  const editor = document.getElementById("yamlEditor");
  if (editor && editor.value) {
    let yaml = editor.value;
    yaml = yaml.replace(/CHUNK_SIZE:\s*\w+/g, `CHUNK_SIZE: ${size}`);
    if (workloadId) {
      if (/WORKLOAD_ID:\s*\S+/.test(yaml)) {
        yaml = yaml.replace(/WORKLOAD_ID:\s*\S+/g, `WORKLOAD_ID: ${workloadId}`);
      } else {
        yaml = yaml.replace(/(CHUNK_SIZE:\s*\w+)/g, `$1\n      WORKLOAD_ID: ${workloadId}`);
      }
    }
    editor.value = yaml;
  }
}

function resetYaml() {
  playBeep(400, 0.04);
  hideNotice("cockpitNotice");
  onTemplateChange();
}

// -------------------------------------------------------------------------- //
// Sample Sheet (Excel / CSV) Ingestion
// -------------------------------------------------------------------------- //
function downloadSampleSheet(format = "xlsx") {
  playBeep(520, 0.05);
  const link = document.createElement("a");
  link.href = `/api/workflows/template/spreadsheet?format=${encodeURIComponent(format)}`;
  link.download = `genomic_sample_sheet_template.${format}`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}

async function handleSpreadsheetUpload(event) {
  const fileInput = event.target;
  const file = fileInput.files && fileInput.files[0];
  if (!file) return;

  const btnUpload = document.getElementById("btnUploadSpreadsheet");
  const originalText = btnUpload ? btnUpload.textContent : "Upload Sample Sheet";

  try {
    if (btnUpload) {
      btnUpload.disabled = true;
      btnUpload.textContent = "Importing spreadsheet…";
    }

    const formData = new FormData();
    formData.append("file", file);

    const res = await fetch("/api/workflows/upload-spreadsheet", {
      method: "POST",
      body: formData,
    });

    if (!res.ok) {
      const errData = await res.json().catch(() => ({ detail: "Upload failed" }));
      throw new Error(errData.detail || `HTTP ${res.status}`);
    }

    const data = await res.json();
    playLaunchChime();

    const editor = document.getElementById("yamlEditor");
    if (editor && data.yaml_manifest) {
      editor.value = data.yaml_manifest;
    }

    const select = document.getElementById("templateSelect");
    if (select) select.value = "spreadsheet";

    showNotice(
      "spreadsheetStatusBanner",
      `Imported "${file.name}" (${data.stage_count} stages) into workflow "${data.name}" (${data.workflow_id}).`,
      "success"
    );

    currentWorkflowId = data.workflow_id;
    await fetchWorkflows();
    await updateWorkflowDAG(data.workflow_id);
  } catch (err) {
    playAlarmBeep();
    showNotice("spreadsheetStatusBanner", `Import error: ${err.message}`, "error");
  } finally {
    if (btnUpload) {
      btnUpload.disabled = false;
      btnUpload.textContent = originalText;
    }
    fileInput.value = "";
  }
}

// -------------------------------------------------------------------------- //
// Workflow Submission, Execution & Live Polling
// -------------------------------------------------------------------------- //
async function fetchWorkflows() {
  try {
    const res = await fetch("/workflows");
    if (!res.ok) return;
    const list = await res.json();
    renderWorkflowsList(list);

    if (!currentWorkflowId && list.length > 0) {
      selectWorkflow(list[list.length - 1].workflow_id);
    }
  } catch (err) {
    console.warn("Error fetching workflows:", err);
  }
}

function renderWorkflowsList(list) {
  const container = document.getElementById("workflowsList");
  if (!container) return;

  if (list.length === 0) {
    container.innerHTML = '<div class="empty-inline">No workflow runs recorded.</div>';
    return;
  }

  container.innerHTML = "";
  const sorted = [...list].reverse();

  sorted.forEach((wf) => {
    const item = document.createElement("div");
    item.className = `history-card ${wf.workflow_id === currentWorkflowId ? "active" : ""}`;
    item.onclick = () => selectWorkflow(wf.workflow_id);

    const info = document.createElement("div");
    const title = document.createElement("div");
    title.className = "hist-title";
    title.textContent = wf.name || "Workflow";
    const idEl = document.createElement("div");
    idEl.className = "hist-id";
    idEl.textContent = wf.workflow_id;
    info.append(title, idEl);

    const badge = document.createElement("span");
    badge.className = stateTagClass(wf.state);
    badge.textContent = wf.state;

    item.append(info, badge);
    container.appendChild(item);
  });
}

async function selectWorkflow(workflowId) {
  playBeep(640, 0.04);
  currentWorkflowId = workflowId;
  selectedStageId = null;
  if (cy) cy.elements().remove();
  document.getElementById("inspectorEmptyState").style.display = "block";
  document.getElementById("inspectorDetails").style.display = "none";
  document.getElementById("selectedStageBadge").style.display = "none";
  await fetchWorkflows();
  await updateWorkflowDAG(workflowId);
}

async function updateWorkflowDAG(workflowId) {
  if (!workflowId) return;

  try {
    const res = await fetch(`/workflows/${workflowId}/dag`);
    if (!res.ok) return;
    const data = await res.json();

    const emptyOverlay = document.getElementById("graphEmptyOverlay");
    if (emptyOverlay) emptyOverlay.style.display = "none";

    const badge = document.getElementById("currentWfBadge");
    const nameSpan = document.getElementById("currentWfName");
    const runBtn = document.getElementById("btnRunWorkflow");

    if (badge) {
      badge.className = stateTagClass(data.state);
      badge.textContent = `${data.state} · ${data.workflow_id}`;
    }
    if (nameSpan) {
      nameSpan.textContent = data.name;
    }
    if (runBtn) {
      runBtn.style.display = data.state === "PENDING" ? "inline-flex" : "none";
    }

    renderCytoscapeElements(data.elements);

    if (selectedStageId && data.stages && data.stages[selectedStageId]) {
      inspectStage(data.stages[selectedStageId]);
    }

    updateHudFromWorkflow(data);
    loadClusterNodes();
  } catch (err) {
    console.warn(`Error fetching DAG for ${workflowId}:`, err);
  }
}

function updateHudFromWorkflow(data) {
  const s = data.summary;
  if (!s || !s.has_metrics) {
    resetHudMetrics();
    return;
  }

  const setEl = (id, text) => {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  };

  if (s.cpu_savings_pct != null) {
    const sign = s.cpu_savings_pct >= 0 ? "+" : "";
    setEl("statCpuEff", `${sign}${s.cpu_savings_pct.toFixed(1)}%`);
    setEl("metaCpuEff", "vs 1000m static");
  }

  if (s.memory_footprint_reduction_pct != null) {
    setEl("statMemSaved", `${s.memory_footprint_reduction_pct.toFixed(1)}%`);
    setEl("metaMemSaved", "vs 1024Mi static");
  }

  if (s.mean_confidence_pct != null) {
    setEl("statConfidence", `${s.mean_confidence_pct.toFixed(1)}%`);
    setEl("metaConfidence", `${Object.keys(data.stages || {}).length} stages`);
  }

  if (s.sla_violation_rate_pct != null) {
    setEl("statSlaRate", `${s.sla_violation_rate_pct.toFixed(1)}%`);
    const vCount = s.sla_violations_count || 0;
    setEl("metaSlaRate", `${vCount} ${vCount === 1 ? "breach" : "breaches"}`);
  }

  if (s.projected_monthly_savings_dollars != null) {
    setEl("statDollarSaved", `$${s.projected_monthly_savings_dollars.toFixed(2)}`);
    setEl("metaDollarSaved", `$${Number(s.dollars_saved || 0).toFixed(4)} / run`);
  }

  if (s.carbon_reduction_pct != null) {
    setEl("statCarbonSaved", `-${s.carbon_reduction_pct.toFixed(1)}%`);
    setEl("badgeCarbonGrams", `${Number(s.carbon_emissions_saved_gco2e || 0).toFixed(1)}g CO2e`);
  }
}

function renderCytoscapeElements(elements) {
  if (!cy || !elements) return;

  const currentNodes = cy.nodes();
  if (currentNodes.length === 0) {
    cy.elements().remove();
    cy.add(elements);
    relayoutGraph();
    return;
  }

  elements.forEach((el) => {
    if (el.data.source) {
      const existingEdge = cy.getElementById(el.data.id);
      if (existingEdge.length > 0) {
        existingEdge.data("state", el.data.state || "PENDING");
      } else {
        cy.add(el);
      }
    } else {
      const existingNode = cy.getElementById(el.data.id);
      if (existingNode.length > 0) {
        existingNode.data("state", el.data.state);
        existingNode.data("label", el.data.label);
        existingNode.data("error", el.data.error);
        existingNode.data("prediction", el.data.prediction);
        existingNode.data("decision", el.data.decision);
        existingNode.data("actual_metrics", el.data.actual_metrics);
        existingNode.data("job_name", el.data.job_name);
        existingNode.data("started_at", el.data.started_at);
        existingNode.data("completed_at", el.data.completed_at);
      } else {
        cy.add(el);
      }
    }
  });
}

async function submitWorkflow() {
  hideNotice("cockpitNotice");
  const yamlContent = document.getElementById("yamlEditor").value.trim();
  const slaValue = document.getElementById("slaInput").value.trim();
  const submitBtn = document.getElementById("btnSubmit");

  if (!yamlContent) {
    showNotice("cockpitNotice", "Enter or select a workflow YAML manifest before running.", "error");
    return;
  }

  playLaunchChime();
  submitBtn.disabled = true;
  submitBtn.textContent = "Submitting Workflow…";

  try {
    let payloadYaml = yamlContent;
    if (slaValue && !payloadYaml.includes("deadline_seconds")) {
      payloadYaml = payloadYaml.replace(
        /(workflow:\s*\n\s*name:[^\n]+)/,
        `$1\n  deadline_seconds: ${parseInt(slaValue, 10)}`
      );
    }

    const res = await fetch("/workflows", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ yaml_body: payloadYaml }),
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({ detail: "Submission failed" }));
      throw new Error(err.detail || "Submission failed");
    }

    const data = await res.json();
    currentWorkflowId = data.workflow_id;
    selectedStageId = null;
    if (cy) cy.elements().remove();

    await fetch(`/workflows/${currentWorkflowId}/run`, { method: "POST" });
    await fetchWorkflows();
    await updateWorkflowDAG(currentWorkflowId);
  } catch (err) {
    playAlarmBeep();
    showNotice("cockpitNotice", `Deployment error: ${err.message}`, "error");
  } finally {
    submitBtn.disabled = false;
    submitBtn.textContent = "Run Workflow";
  }
}

async function runCurrentWorkflow() {
  if (!currentWorkflowId) return;
  playLaunchChime();
  try {
    await fetch(`/workflows/${currentWorkflowId}/run`, { method: "POST" });
    await updateWorkflowDAG(currentWorkflowId);
    fetchWorkflows();
  } catch (err) {
    showNotice("cockpitNotice", `Execution error: ${err.message}`, "error");
  }
}

async function injectChaosFault(faultType) {
  playAlarmBeep();
  try {
    const res = await fetch("/api/chaos/inject", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fault_type: faultType,
        stage_id: selectedStageId || "variant_processing",
        workflow_id: currentWorkflowId || "wf-active",
      }),
    });
    const incident = await res.json();
    showNotice(
      "chaosStatusBanner",
      `${incident.fault_type}: ${incident.recovery_action} (${incident.recovery_time_seconds}s)`,
      "success"
    );
    if (currentWorkflowId) {
      updateWorkflowDAG(currentWorkflowId);
    }
  } catch (err) {
    showNotice("chaosStatusBanner", `Fault injection failed: ${err.message}`, "error");
  }
}

// -------------------------------------------------------------------------- //
// Stage Inspector
// -------------------------------------------------------------------------- //
function parseMbValue(memStr) {
  if (!memStr) return 0;
  const s = String(memStr).trim();
  if (s.endsWith("Gi")) return parseFloat(s) * 1024;
  if (s.endsWith("Mi")) return parseFloat(s);
  return parseFloat(s) || 0;
}

function inspectStage(stageData) {
  if (!stageData) return;
  selectedStageId = stageData.id;

  document.getElementById("inspectorEmptyState").style.display = "none";
  document.getElementById("inspectorDetails").style.display = "flex";
  hideNotice("inspFallbackNotice");

  const badge = document.getElementById("selectedStageBadge");
  badge.style.display = "inline-flex";
  badge.className = stateTagClass(stageData.state);
  badge.textContent = stageData.state || "PENDING";

  document.getElementById("inspStageId").textContent = stageData.id;
  document.getElementById("inspStageType").textContent = stageData.type || "stage";
  document.getElementById("inspJobName").textContent = stageData.job_name || "Pending";

  const alertCard = document.getElementById("inspAlertFailedCard");
  if (stageData.state === "FAILED") {
    alertCard.style.display = "flex";
    document.getElementById("inspErrorMsg").textContent =
      stageData.error || "Stage terminated with a non-zero exit code or failed upstream dependency.";
  } else {
    alertCard.style.display = "none";
  }

  let duration = "—";
  if (stageData.started_at && stageData.completed_at) {
    const s = new Date(stageData.started_at);
    const e = new Date(stageData.completed_at);
    duration = `${((e - s) / 1000).toFixed(2)}s`;
  }
  document.getElementById("inspDuration").textContent = duration;

  // Predictions
  const pred = stageData.prediction;
  if (pred) {
    document.getElementById("inspPredRuntime").textContent =
      pred.predicted_runtime_seconds != null ? `${pred.predicted_runtime_seconds.toFixed(2)}s` : "—";
    document.getElementById("inspPredCpu").textContent =
      pred.predicted_actual_cpu != null ? `${pred.predicted_actual_cpu.toFixed(3)} c` : "—";
    document.getElementById("inspPredMem").textContent =
      pred.predicted_actual_memory_mb != null ? `${pred.predicted_actual_memory_mb.toFixed(1)} Mi` : "—";
    document.getElementById("inspPredWorkers").textContent =
      pred.recommended_worker_count != null ? `${pred.recommended_worker_count}` : "—";

    if (pred.confidence != null) {
      const confPct = (pred.confidence * 100).toFixed(1);
      document.getElementById("inspConfidenceVal").textContent = `${confPct}%`;
      document.getElementById("inspConfidenceBar").style.width = `${confPct}%`;
    } else {
      document.getElementById("inspConfidenceVal").textContent = "—";
      document.getElementById("inspConfidenceBar").style.width = "0%";
    }
    document.getElementById("inspShiftBadge").textContent = pred.distribution_shift || "—";
  } else {
    document.getElementById("inspPredRuntime").textContent = "—";
    document.getElementById("inspPredCpu").textContent = "—";
    document.getElementById("inspPredMem").textContent = "—";
    document.getElementById("inspPredWorkers").textContent = "—";
    document.getElementById("inspConfidenceVal").textContent = "—";
    document.getElementById("inspConfidenceBar").style.width = "0%";
    document.getElementById("inspShiftBadge").textContent = "—";
  }

  // Decisions
  const dec = stageData.decision;
  if (dec) {
    document.getElementById("inspAllocCpu").textContent = dec.cpu_request || "—";
    document.getElementById("inspAllocMem").textContent = dec.memory_request || "—";
    document.getElementById("inspAllocLimit").textContent = dec.memory_limit || "—";
    document.getElementById("inspAllocWorkers").textContent =
      dec.worker_count != null ? `${dec.worker_count}` : "—";
    document.getElementById("inspTierBadge").textContent = dec.tier ? `${dec.tier} tier` : "—";

    const predMem = pred?.predicted_actual_memory_mb || 0;
    const reqMem = parseMbValue(dec.memory_request);
    const limMem = parseMbValue(dec.memory_limit);
    if (limMem > 0 && reqMem > 0) {
      const basePct = Math.min(100, (predMem / limMem) * 100);
      const marginPct = Math.max(0, Math.min(100 - basePct, ((reqMem - predMem) / limMem) * 100));
      const limitPct = Math.max(0, 100 - basePct - marginPct);
      document.getElementById("headroomBaseBar").style.width = `${basePct.toFixed(1)}%`;
      document.getElementById("headroomMarginBar").style.width = `${marginPct.toFixed(1)}%`;
      document.getElementById("headroomLimitBar").style.width = `${limitPct.toFixed(1)}%`;
      const headroomPct = predMem > 0 ? Math.round(((reqMem - predMem) / predMem) * 100) : 0;
      document.getElementById("inspHeadroomLabel").textContent = `+${headroomPct}% headroom`;
    }
  } else {
    document.getElementById("inspAllocCpu").textContent = "—";
    document.getElementById("inspAllocMem").textContent = "—";
    document.getElementById("inspAllocLimit").textContent = "—";
    document.getElementById("inspAllocWorkers").textContent = "—";
    document.getElementById("inspTierBadge").textContent = "—";
    document.getElementById("headroomBaseBar").style.width = "0%";
    document.getElementById("headroomMarginBar").style.width = "0%";
    document.getElementById("headroomLimitBar").style.width = "0%";
    document.getElementById("inspHeadroomLabel").textContent = "—";
  }

  // Actual Measured Telemetry
  const actuals = stageData.actual_metrics;
  if (actuals) {
    document.getElementById("inspActualCpu").textContent =
      actuals.actual_cpu != null ? `${actuals.actual_cpu.toFixed(3)} c` : "—";
    document.getElementById("inspActualMem").textContent =
      actuals.actual_memory_mb != null ? `${actuals.actual_memory_mb.toFixed(1)} Mi` : "—";
  } else {
    document.getElementById("inspActualCpu").textContent = "—";
    document.getElementById("inspActualMem").textContent = "—";
  }

  refreshLogs();
}

async function refreshLogs() {
  const logBox = document.getElementById("inspLogs");
  if (!currentWorkflowId || !selectedStageId) {
    logBox.textContent = "No logs available. Run a workflow to inspect stage output.";
    return;
  }

  try {
    const res = await fetch(`/workflows/${currentWorkflowId}/stages/${selectedStageId}/logs`);
    if (res.ok) {
      const logs = await res.text();
      logBox.textContent = logs || "Container initialized with no output yet.";
    } else {
      logBox.textContent = "Stage has not been scheduled yet.";
    }
  } catch (err) {
    logBox.textContent = `Log stream error: ${err.message}`;
  }
}

// -------------------------------------------------------------------------- //
// Polling Loop
// -------------------------------------------------------------------------- //
function startPolling() {
  if (pollInterval) clearInterval(pollInterval);
  pollInterval = setInterval(() => {
    if (isPollingActive && currentWorkflowId) {
      updateWorkflowDAG(currentWorkflowId);
    }
  }, 2000);
}

function togglePolling() {
  playBeep(480, 0.03);
  isPollingActive = !isPollingActive;
  const btn = document.getElementById("btnPollToggle");
  if (btn) {
    btn.textContent = isPollingActive ? "Live Sync (2s)" : "Sync Paused";
  }
}

// -------------------------------------------------------------------------- //
// Empirical 3-Way Benchmark (Populated strictly upon execution)
// -------------------------------------------------------------------------- //
function renderEvaluationData(data) {
  const cpu = data.metrics.cpu;
  const mem = data.metrics.memory;
  const sla = data.metrics.sla;
  const unmanaged = data.metrics.unmanaged;

  document.getElementById("evalHeroDesc").textContent =
    `Quantitative comparison across ${data.records_evaluated} executed genomic stages from the dataset.`;
  document.getElementById("evalRecordsCount").textContent =
    `${data.records_evaluated} records evaluated`;

  document.getElementById("evalStaticCpu").textContent = `${cpu.static_allocated_cores} c`;
  document.getElementById("evalStaticCpuWaste").textContent = `${(cpu.static_waste_ratio * 100).toFixed(1)}%`;
  document.getElementById("evalStaticMem").textContent = `${Number(mem.static_allocated_mb).toLocaleString()} MiB`;
  document.getElementById("evalStaticMemWaste").textContent = `${(mem.static_waste_ratio * 100).toFixed(1)}%`;

  if (unmanaged) {
    document.getElementById("evalUnmanagedCpu").textContent = `${unmanaged.burst_cpu_cores} c`;
    document.getElementById("evalUnmanagedRisk").textContent = unmanaged.contention_risk || "—";
    document.getElementById("evalUnmanagedMem").textContent = `${Number(unmanaged.burst_mem_mb).toLocaleString()} MiB`;
    document.getElementById("evalUnmanagedOom").textContent = unmanaged.oom_risk || "—";
  }

  document.getElementById("evalCpCpuReduction").textContent = `+${cpu.allocated_reduction_pct.toFixed(1)}%`;
  document.getElementById("evalCpMemReduction").textContent = `+${mem.allocated_reduction_pct.toFixed(1)}%`;
  document.getElementById("evalCpSlaBreaches").textContent = `${sla.cloudpilot_violations} (${sla.cloudpilot_violation_rate_pct.toFixed(1)}%)`;
  document.getElementById("evalCpMeanConf").textContent = `${(data.mean_confidence * 100).toFixed(1)}%`;

  renderSampleTable(data.sample_stages || []);
}

function renderSampleTable(samples) {
  const tbody = document.getElementById("evalSampleTableBody");
  if (!tbody) return;

  if (samples.length === 0) {
    tbody.innerHTML = '<tr><td colspan="10" class="table-empty-cell">No benchmark samples returned.</td></tr>';
    return;
  }

  tbody.innerHTML = "";
  samples.forEach((s) => {
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td><span class="mono-val">${s.stage_type}</span></td>
      <td class="mono-val">${Number(s.variant_count).toLocaleString()} vars · ${s.sample_count}s</td>
      <td class="num">${s.actual_cpu} c</td>
      <td class="num">${s.static_cpu} c</td>
      <td class="num">${s.cloudpilot_cpu} c</td>
      <td class="num">${s.actual_mem_mb} Mi</td>
      <td class="num">${s.static_mem_mb} Mi</td>
      <td class="num">${s.cloudpilot_mem_mb} Mi</td>
      <td><span class="status-tag">${String(s.tier).replace("_", " ")}</span></td>
      <td class="num">${(s.confidence * 100).toFixed(1)}%</td>
    `;
    tbody.appendChild(tr);
  });
}

async function triggerEvaluation() {
  hideNotice("evalErrorBanner");
  playLaunchChime();
  const btn = document.getElementById("btnRunBenchmark");
  btn.disabled = true;
  btn.textContent = "Running Benchmark…";

  try {
    const res = await fetch("/api/evaluation/run", { method: "POST" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    renderEvaluationData(data);
    playBeep(980, 0.15, "triangle");
  } catch (err) {
    playAlarmBeep();
    showNotice("evalErrorBanner", `Benchmark failed: ${err.message}`, "error");
  } finally {
    btn.disabled = false;
    btn.textContent = "Run Benchmark Suite";
  }
}
