import * as XLSX from "xlsx";
import yaml from "js-yaml";
import { validateWorkflow, WorkflowDAG, WorkflowValidationError } from "./dag.js";

export const SAMPLE_RECORDS = [
  {
    stage_id: "qc",
    stage_type: "vcf_stats",
    depends_on: "",
    chromosome: 22,
    region_size_bp: 100000,
    variant_count: 1170,
    sample_count: 100,
    dataset_size_mb: 0.03,
    threads: 1,
    cpu_request: "500m",
    memory_request: "512Mi",
  },
  {
    stage_id: "filtering",
    stage_type: "filtering",
    depends_on: "qc",
    chromosome: 22,
    region_size_bp: 100000,
    variant_count: 1170,
    sample_count: 100,
    dataset_size_mb: 0.03,
    threads: 1,
    cpu_request: "500m",
    memory_request: "512Mi",
  },
  {
    stage_id: "variant_processing",
    stage_type: "variant_processing",
    depends_on: "filtering",
    chromosome: 22,
    region_size_bp: 1000000,
    variant_count: 17985,
    sample_count: 500,
    dataset_size_mb: 0.9,
    threads: 2,
    cpu_request: "1000m",
    memory_request: "1Gi",
  },
  {
    stage_id: "feature_extraction",
    stage_type: "feature_extraction",
    depends_on: "filtering",
    chromosome: 22,
    region_size_bp: 1000000,
    variant_count: 17985,
    sample_count: 500,
    dataset_size_mb: 0.9,
    threads: 2,
    cpu_request: "1000m",
    memory_request: "1Gi",
  },
  {
    stage_id: "analysis",
    stage_type: "analysis",
    depends_on: "variant_processing,feature_extraction",
    chromosome: 22,
    region_size_bp: 4000000,
    variant_count: 109665,
    sample_count: 2504,
    dataset_size_mb: 19.84,
    threads: 4,
    cpu_request: "1000m",
    memory_request: "1Gi",
  },
];

export function generateTemplate(format = "xlsx") {
  const worksheet = XLSX.utils.json_to_sheet(SAMPLE_RECORDS);
  if (format.toLowerCase() === "csv" || format.toLowerCase() === "text/csv") {
    const csv = XLSX.utils.sheet_to_csv(worksheet);
    return Buffer.from(csv, "utf-8");
  }
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, "Genomic_Workflow");
  return XLSX.write(workbook, { type: "buffer", bookType: "xlsx" });
}

function normalizeColName(col) {
  return String(col).trim().toLowerCase().replace(/[\s-]+/g, "_");
}

export function parseSpreadsheet(buffer, filename = "sample_sheet.xlsx") {
  let workbook;
  try {
    workbook = XLSX.read(buffer, { type: "buffer" });
  } catch (err) {
    throw new WorkflowValidationError(`Could not read spreadsheet file '${filename}': ${err.message}`);
  }

  const firstSheetName = workbook.SheetNames[0];
  if (!firstSheetName) {
    throw new WorkflowValidationError("The uploaded spreadsheet has no sheets.");
  }

  const rows = XLSX.utils.sheet_to_json(workbook.Sheets[firstSheetName], { defval: "" });
  if (!rows || rows.length === 0) {
    throw new WorkflowValidationError("The uploaded spreadsheet is empty. Please provide at least one stage row.");
  }

  const stages = rows.map((row, idx) => {
    const normMap = {};
    for (const [k, v] of Object.entries(row)) {
      normMap[normalizeColName(k)] = v;
    }

    const getVal = (aliases, defVal = null) => {
      for (const alias of aliases) {
        const val = normMap[normalizeColName(alias)];
        if (val !== undefined && val !== null && String(val).trim() !== "") {
          return val;
        }
      }
      return defVal;
    };

    const stageId = String(getVal(["stage_id", "id", "stage_name", "stage"], `stage_${idx + 1}`)).trim();
    const stageType = String(getVal(["stage_type", "type", "operation"], "vcf_stats")).trim();
    const depsRaw = String(getVal(["depends_on", "dependencies", "parents"], "")).trim();
    const dependsOn = depsRaw
      ? depsRaw.replace(/[;\s]+/g, ",").split(",").map((d) => d.trim()).filter(Boolean)
      : [];

    const chromosome = String(getVal(["chromosome", "chr"], "22"));
    const regionSize = parseInt(getVal(["region_size_bp", "region_size", "region"], 1000000), 10) || 1000000;
    const variantCount = parseInt(getVal(["variant_count", "variants"], 17985), 10) || 17985;
    const sampleCount = parseInt(getVal(["sample_count", "samples"], 500), 10) || 500;
    const datasetSizeMb = parseFloat(getVal(["dataset_size_mb", "size_mb", "file_size_mb"], 0.9)) || 0.9;
    const threads = parseInt(getVal(["threads", "workers", "worker_count"], 1), 10) || 1;

    let chunkSize = "medium";
    if (regionSize <= 250000 && variantCount <= 5000) chunkSize = "small";
    else if (regionSize >= 3000000 || variantCount >= 50000) chunkSize = "large";

    const env = {
      CHROMOSOME: chromosome,
      REGION_SIZE: String(regionSize),
      VARIANT_COUNT: String(variantCount),
      SAMPLE_COUNT: String(sampleCount),
      DATASET_SIZE_MB: datasetSizeMb.toFixed(4),
      CHUNK_SIZE: chunkSize,
      THREADS: String(threads),
    };

    const cpuReq = getVal(["cpu_request", "cpu"], null);
    const memReq = getVal(["memory_request", "memory"], null);

    return {
      id: stageId,
      type: stageType,
      depends_on: dependsOn,
      image: null,
      command: null,
      env,
      cpu: cpuReq != null ? String(cpuReq).trim() : null,
      memory: memReq != null ? String(memReq).trim() : null,
      limit_memory: null,
    };
  });

  let cleanWfName = filename
    .replace(/\.[^.]+$/, "")
    .toLowerCase()
    .replace(/[\s_]+/g, "-");
  if (!cleanWfName || ["sample", "manifest", "input"].includes(cleanWfName)) {
    cleanWfName = "genomic-spreadsheet-workflow";
  }

  const workflowDef = {
    name: cleanWfName,
    stages,
    deadline_seconds: null,
    self_healing: true,
  };

  validateWorkflow(workflowDef);
  new WorkflowDAG(workflowDef);

  const yamlObj = {
    workflow: {
      name: workflowDef.name,
      self_healing: workflowDef.self_healing,
    },
    stages: stages.map((s) => {
      const obj = { id: s.id, type: s.type };
      if (s.depends_on.length > 0) obj.depends_on = s.depends_on;
      if (s.cpu) obj.cpu = s.cpu;
      if (s.memory) obj.memory = s.memory;
      if (s.env) obj.env = s.env;
      return obj;
    }),
  };

  const yamlStr = yaml.dump(yamlObj, { sortKeys: false });
  return { workflowDef, yamlStr };
}
