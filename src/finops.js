const AWS_CPU_CORE_HOUR_COST = 0.0404;
const AWS_MEM_GB_HOUR_COST = 0.005;
const AWS_SPOT_DISCOUNT_PCT = 68.0;

const CPU_WATTS_PER_CORE = 10.5;
const MEMORY_WATTS_PER_GB = 0.38;
const DATACENTER_PUE = 1.18;

const GRID_INTENSITIES = {
  "us-east-1": 379.2,
  "eu-west-1": 285.4,
  "ap-south-1": 634.0,
  "global-avg": 394.0,
};

function round(val, decimals) {
  const factor = 10 ** decimals;
  return Math.round(val * factor) / factor;
}

export function calculateStageCost(cpuCores, memMb, runtimeSeconds, isSpot = false) {
  const runtimeHours = Math.max(0.0001, runtimeSeconds / 3600.0);
  const memGb = memMb / 1024.0;

  const cpuCost = cpuCores * runtimeHours * AWS_CPU_CORE_HOUR_COST;
  const memCost = memGb * runtimeHours * AWS_MEM_GB_HOUR_COST;
  const baseCost = cpuCost + memCost;
  const finalCost = isSpot ? baseCost * (1.0 - AWS_SPOT_DISCOUNT_PCT / 100.0) : baseCost;

  return {
    cpu_cost: round(cpuCost, 6),
    mem_cost: round(memCost, 6),
    total_cost: round(finalCost, 6),
    core_hours: round(cpuCores * runtimeHours, 6),
    mem_gb_hours: round(memGb * runtimeHours, 6),
  };
}

export function calculateWorkflowFinops(stages, workflowsPerMonth = 5000) {
  let staticCost = 0;
  let cpCost = 0;
  let staticCoreHours = 0;
  let cpCoreHours = 0;
  let staticGbHours = 0;
  let cpGbHours = 0;

  for (const s of stages) {
    const runtimeSec = Number(s.runtime_seconds ?? 5.0);
    const actRuntimeSec = Math.max(0.5, runtimeSec);

    const st = calculateStageCost(1.0, 1024.0, actRuntimeSec);
    staticCost += st.total_cost;
    staticCoreHours += st.core_hours;
    staticGbHours += st.mem_gb_hours;

    const cpCpu = Number(s.cloudpilot_cpu ?? 0.6);
    const cpMem = Number(s.cloudpilot_mem_mb ?? 128.0);
    const isSpot = Boolean(s.is_spot);
    const cp = calculateStageCost(cpCpu, cpMem, actRuntimeSec, isSpot);
    cpCost += cp.total_cost;
    cpCoreHours += cp.core_hours;
    cpGbHours += cp.mem_gb_hours;
  }

  const dollarsSaved = Math.max(0.0, staticCost - cpCost);
  const savingsPct = staticCost > 0 ? (dollarsSaved / staticCost) * 100.0 : 0.0;
  const monthlySavings = dollarsSaved * workflowsPerMonth;

  return {
    static_cost_dollars: round(staticCost, 4),
    cloudpilot_cost_dollars: round(cpCost, 4),
    dollars_saved: round(dollarsSaved, 4),
    savings_pct: round(savingsPct, 1),
    core_hours_allocated_static: round(staticCoreHours, 4),
    core_hours_allocated_cloudpilot: round(cpCoreHours, 4),
    mem_gb_hours_allocated_static: round(staticGbHours, 4),
    mem_gb_hours_allocated_cloudpilot: round(cpGbHours, 4),
    projected_monthly_savings_dollars: round(monthlySavings, 2),
  };
}

export function calculateStageCarbon(cpuCores, memMb, runtimeSeconds, region = "us-east-1") {
  const runtimeHours = Math.max(0.0001, runtimeSeconds / 3600.0);
  const memGb = memMb / 1024.0;
  const gridIntensity = GRID_INTENSITIES[region] ?? GRID_INTENSITIES["global-avg"];

  const totalWatts = (cpuCores * CPU_WATTS_PER_CORE + memGb * MEMORY_WATTS_PER_GB) * DATACENTER_PUE;
  const energyKwh = (totalWatts * runtimeHours) / 1000.0;
  const emissionsGco2e = energyKwh * gridIntensity;

  return {
    energy_kwh: round(energyKwh, 8),
    emissions_gco2e: round(emissionsGco2e, 6),
    power_watts: round(totalWatts, 2),
  };
}

export function calculateWorkflowCarbon(stages, region = "us-east-1", workflowsScaleFactor = 5000) {
  const gridIntensity = GRID_INTENSITIES[region] ?? GRID_INTENSITIES["global-avg"];
  let staticKwh = 0;
  let cpKwh = 0;
  let staticGco2e = 0;
  let cpGco2e = 0;

  for (const s of stages) {
    const runtimeSec = Number(s.runtime_seconds ?? 5.0);
    const actRuntimeSec = Math.max(0.5, runtimeSec);

    const st = calculateStageCarbon(1.0, 1024.0, actRuntimeSec, region);
    staticKwh += st.energy_kwh;
    staticGco2e += st.emissions_gco2e;

    const cpCpu = Number(s.cloudpilot_cpu ?? 0.6);
    const cpMem = Number(s.cloudpilot_mem_mb ?? 128.0);
    const cp = calculateStageCarbon(cpCpu, cpMem, actRuntimeSec, region);
    cpKwh += cp.energy_kwh;
    cpGco2e += cp.emissions_gco2e;
  }

  const totalStaticKwh = staticKwh * workflowsScaleFactor;
  const totalCpKwh = cpKwh * workflowsScaleFactor;
  const totalStaticGco2e = staticGco2e * workflowsScaleFactor;
  const totalCpGco2e = cpGco2e * workflowsScaleFactor;

  const emissionsSaved = Math.max(0.0, totalStaticGco2e - totalCpGco2e);
  const energySaved = Math.max(0.0, totalStaticKwh - totalCpKwh);
  const reductionPct = totalStaticGco2e > 0 ? (emissionsSaved / totalStaticGco2e) * 100.0 : 0.0;
  const treesEquivalent = round(emissionsSaved / 21770.0, 3);

  return {
    static_energy_kwh: round(totalStaticKwh, 4),
    cloudpilot_energy_kwh: round(totalCpKwh, 4),
    energy_saved_kwh: round(energySaved, 4),
    static_emissions_gco2e: round(totalStaticGco2e, 2),
    cloudpilot_emissions_gco2e: round(totalCpGco2e, 2),
    emissions_saved_gco2e: round(emissionsSaved, 2),
    emissions_reduction_pct: round(reductionPct, 1),
    trees_equivalent_annual: treesEquivalent,
    cloud_region: region,
    grid_intensity_gco2e_per_kwh: gridIntensity,
  };
}
