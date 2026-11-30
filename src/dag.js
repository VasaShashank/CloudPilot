import yaml from "js-yaml";

export class WorkflowParseError extends Error {
  constructor(message) {
    super(message);
    this.name = "WorkflowParseError";
  }
}

export class WorkflowValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = "WorkflowValidationError";
  }
}

export class CyclicDependencyError extends Error {
  constructor(message) {
    super(message);
    this.name = "CyclicDependencyError";
  }
}

export function parseWorkflowString(yamlString) {
  let data;
  try {
    data = yaml.load(yamlString);
  } catch (err) {
    throw new WorkflowParseError(`Invalid YAML formatting: ${err.message}`);
  }

  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new WorkflowParseError("Root element must be a dictionary");
  }

  if (!data.workflow || typeof data.workflow !== "object" || Array.isArray(data.workflow)) {
    throw new WorkflowParseError("Missing or invalid 'workflow' key");
  }

  const workflowData = data.workflow;
  if (!workflowData.name) {
    throw new WorkflowParseError("Workflow missing 'name'");
  }

  let stagesData = null;
  if (Array.isArray(workflowData.stages)) {
    stagesData = workflowData.stages;
  } else if (Array.isArray(data.stages)) {
    stagesData = data.stages;
  }

  if (!stagesData || stagesData.length === 0) {
    throw new WorkflowParseError("Workflow missing 'stages' or 'stages' is empty");
  }

  const stages = stagesData.map((stage, idx) => {
    if (!stage || typeof stage !== "object" || Array.isArray(stage)) {
      throw new WorkflowParseError(`Stage at index ${idx} must be a dictionary`);
    }
    if (!stage.id) {
      throw new WorkflowParseError(`Stage at index ${idx} missing 'id'`);
    }
    if (!stage.type) {
      throw new WorkflowParseError(`Stage at index ${idx} missing 'type'`);
    }

    const dependsOn = stage.depends_on ?? [];
    if (!Array.isArray(dependsOn)) {
      throw new WorkflowParseError(`Stage '${stage.id}' depends_on must be a list`);
    }

    const envObj = stage.env && typeof stage.env === "object"
      ? Object.fromEntries(Object.entries(stage.env).map(([k, v]) => [String(k), String(v)]))
      : null;

    return {
      id: String(stage.id),
      type: String(stage.type),
      depends_on: dependsOn.map(String),
      image: stage.image ?? null,
      command: Array.isArray(stage.command) ? stage.command.map(String) : null,
      env: envObj,
      cpu: stage.cpu != null ? String(stage.cpu) : null,
      memory: stage.memory != null ? String(stage.memory) : null,
      limit_memory: stage.limit_memory != null ? String(stage.limit_memory) : null,
    };
  });

  return {
    name: String(workflowData.name),
    stages,
    deadline_seconds: workflowData.deadline_seconds != null ? Number(workflowData.deadline_seconds) : null,
    self_healing: Boolean(workflowData.self_healing),
  };
}

export function validateWorkflow(workflow) {
  if (!workflow.stages || workflow.stages.length === 0) {
    throw new WorkflowValidationError("Workflow must have at least one stage");
  }

  const stageIds = new Set();
  for (const stage of workflow.stages) {
    if (!stage.id) {
      throw new WorkflowValidationError("Stage missing 'id' or 'id' is empty");
    }
    if (!stage.type) {
      throw new WorkflowValidationError(`Stage '${stage.id}' missing 'type' or 'type' is empty`);
    }
    if (stageIds.has(stage.id)) {
      throw new WorkflowValidationError(`Duplicate stage ID: '${stage.id}'`);
    }
    stageIds.add(stage.id);
  }

  for (const stage of workflow.stages) {
    for (const dep of stage.depends_on || []) {
      if (dep === stage.id) {
        throw new WorkflowValidationError(`Stage '${stage.id}' depends on itself`);
      }
      if (!stageIds.has(dep)) {
        throw new WorkflowValidationError(`Stage '${stage.id}' depends on non-existent stage '${dep}'`);
      }
    }
  }
}

export class WorkflowDAG {
  constructor(workflow) {
    this.stageData = new Map();
    this.preds = new Map();
    this.succs = new Map();
    this.edges = [];

    for (const stage of workflow.stages) {
      this.stageData.set(stage.id, stage);
      this.preds.set(stage.id, []);
      this.succs.set(stage.id, []);
    }

    for (const stage of workflow.stages) {
      for (const dep of stage.depends_on || []) {
        this.preds.get(stage.id).push(dep);
        this.succs.get(dep).push(stage.id);
        this.edges.push([dep, stage.id]);
      }
    }

    // Validate acyclicity via topological sort
    this._topoOrder = this._computeTopologicalOrder();
  }

  _computeTopologicalOrder() {
    const inDegree = new Map();
    for (const [id, p] of this.preds.entries()) {
      inDegree.set(id, p.length);
    }

    const queue = [];
    for (const [id, deg] of inDegree.entries()) {
      if (deg === 0) queue.push(id);
    }

    const order = [];
    while (queue.length > 0) {
      const node = queue.shift();
      order.push(node);
      for (const next of this.succs.get(node) || []) {
        const d = inDegree.get(next) - 1;
        inDegree.set(next, d);
        if (d === 0) queue.push(next);
      }
    }

    if (order.length !== this.stageData.size) {
      throw new CyclicDependencyError("Cycle detected in workflow dependencies");
    }
    return order;
  }

  getRootStages() {
    const roots = [];
    for (const [id, p] of this.preds.entries()) {
      if (p.length === 0) roots.push(id);
    }
    return roots;
  }

  getDependencies(stageId) {
    return [...(this.preds.get(stageId) || [])];
  }

  getDownstream(stageId) {
    return [...(this.succs.get(stageId) || [])];
  }

  getRunnableStages(completedSet) {
    const runnable = [];
    for (const id of this.stageData.keys()) {
      if (!completedSet.has(id)) {
        const deps = this.preds.get(id) || [];
        if (deps.every((d) => completedSet.has(d))) {
          runnable.push(id);
        }
      }
    }
    return runnable;
  }

  topologicalOrder() {
    return [...this._topoOrder];
  }

  getAllStages() {
    return Array.from(this.stageData.keys());
  }

  getStageData(stageId) {
    return this.stageData.get(stageId);
  }
}
