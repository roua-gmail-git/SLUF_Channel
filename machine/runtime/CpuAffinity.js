const childProcess = require('child_process');
const os = require('os');

class CpuAffinity {
  static cpuCount() {
    const count =
      typeof os.availableParallelism === 'function'
        ? os.availableParallelism()
        : os.cpus().length;
    return Math.max(1, Number(count) || 1);
  }

  static parseCpuSet(cpuSet) {
    const value = String(cpuSet ?? '').trim();
    if (value === '' || value.toLowerCase() === 'auto') {
      return undefined;
    }

    const cpus = new Set();
    value.split(',').forEach((part) => {
      const trimmed = part.trim();
      if (trimmed === '') {
        return;
      }
      const rangeMatch = trimmed.match(/^(\d+)-(\d+)$/);
      if (rangeMatch !== null) {
        const start = Number(rangeMatch[1]);
        const end = Number(rangeMatch[2]);
        for (let cpu = Math.min(start, end); cpu <= Math.max(start, end); cpu += 1) {
          cpus.add(cpu);
        }
        return;
      }
      const cpu = Number(trimmed);
      if (Number.isInteger(cpu)) {
        cpus.add(cpu);
      }
    });

    return Array.from(cpus).sort((left, right) => left - right);
  }

  static compressCpuSet(cpus) {
    if (cpus == undefined || cpus.length === 0) {
      return undefined;
    }

    const parts = [];
    let start = cpus[0];
    let previous = cpus[0];

    for (let index = 1; index <= cpus.length; index += 1) {
      const cpu = cpus[index];
      if (cpu === previous + 1) {
        previous = cpu;
        continue;
      }
      parts.push(start === previous ? String(start) : `${start}-${previous}`);
      start = cpu;
      previous = cpu;
    }

    return parts.join(',');
  }

  static defaultBackgroundCpus() {
    const count = CpuAffinity.cpuCount();
    if (count < 2) {
      return undefined;
    }
    return [count - 1];
  }

  static defaultForegroundCpus(backgroundCpus) {
    const count = CpuAffinity.cpuCount();
    if (count < 2) {
      return undefined;
    }

    const background = new Set(backgroundCpus ?? CpuAffinity.defaultBackgroundCpus() ?? []);
    const foreground = [];
    for (let cpu = 0; cpu < count; cpu += 1) {
      if (background.has(cpu) === false) {
        foreground.push(cpu);
      }
    }
    return foreground.length > 0 ? foreground : undefined;
  }

  static normalizeCpuSet(configuredCpuSet, fallbackCpus) {
    const count = CpuAffinity.cpuCount();
    const configuredCpus = CpuAffinity.parseCpuSet(configuredCpuSet);
    const fallback = fallbackCpus ?? [];
    const source = configuredCpus == undefined ? fallback : configuredCpus;
    const valid = source.filter((cpu) => cpu >= 0 && cpu < count);
    if (valid.length > 0) {
      return CpuAffinity.compressCpuSet(valid);
    }
    return CpuAffinity.compressCpuSet(fallback.filter((cpu) => cpu >= 0 && cpu < count));
  }

  static resolveBackgroundCpuSet() {
    return CpuAffinity.normalizeCpuSet(
      process.env.MACHINE_QUGRIDS_BACKGROUND_CPU_SET,
      CpuAffinity.defaultBackgroundCpus()
    );
  }

  static resolveForegroundCpuSet(backgroundCpuSet = CpuAffinity.resolveBackgroundCpuSet()) {
    const backgroundCpus = CpuAffinity.parseCpuSet(backgroundCpuSet) ?? CpuAffinity.defaultBackgroundCpus();
    return CpuAffinity.normalizeCpuSet(
      process.env.MACHINE_QUGRIDS_FOREGROUND_CPU_SET,
      CpuAffinity.defaultForegroundCpus(backgroundCpus)
    );
  }

  static apply(pid, cpuSet, label) {
    if (cpuSet == undefined || cpuSet === '') {
      return false;
    }

    const result = childProcess.spawnSync('taskset', ['-pc', cpuSet, String(pid)], {
      stdio: 'ignore'
    });
    if (result.status !== 0 && process.env.MACHINE_QUGRIDS_AFFINITY_WARNINGS !== '0') {
      console.error('Unable to apply CPU affinity', label || '', 'pid=', pid, 'cpuSet=', cpuSet);
      return false;
    }
    return result.status === 0;
  }

  static applyForegroundProcess() {
    const backgroundCpuSet = CpuAffinity.resolveBackgroundCpuSet();
    const foregroundCpuSet = CpuAffinity.resolveForegroundCpuSet(backgroundCpuSet);
    return CpuAffinity.apply(process.pid, foregroundCpuSet, 'foreground');
  }
}

module.exports = CpuAffinity;
