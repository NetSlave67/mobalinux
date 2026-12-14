// The strip under an SSH terminal with the server's CPU, memory, disk and network.
import { formatSize, formatUptime } from '../shared/format';
import type { ServerStats } from '../shared/types';
import { h } from './dom';
import { icon, type IconName } from './icons';

const rate = (bytes: number): string => `${formatSize(Math.round(bytes))}/s`;

function item(
  name: IconName,
  label: string,
): { el: HTMLElement; text: HTMLElement; meter: HTMLElement } {
  const text = h('span', { className: 'value' });
  const fill = h('span', { className: 'fill' });
  const meter = h('span', { className: 'meter', hidden: true }, fill);
  const el = h(
    'span',
    { className: 'stat', hidden: true, title: label },
    icon(name, 13),
    text,
    meter,
  );
  return { el, text, meter };
}

function setMeter(meter: HTMLElement, percent: number): void {
  meter.hidden = false;
  const fill = meter.firstElementChild as HTMLElement;
  fill.style.width = `${percent}%`;
  meter.dataset.level = percent >= 90 ? 'high' : percent >= 70 ? 'mid' : 'low';
}

export interface StatsBar {
  el: HTMLElement;
  /** null hides the bar (device not supported, or disconnected). */
  update(stats: ServerStats | null): void;
}

export function createStatsBar(): StatsBar {
  const cpu = item('cpu', 'CPU');
  const mem = item('memory', 'Memory');
  const disk = item('disk', 'Disk');
  const net = item('network', 'Network, all interfaces');
  const load = item('cpu', 'Load average (1 minute)');
  load.el.querySelector('svg')!.remove();
  const up = item('clock', 'Uptime');
  const el = h(
    'div',
    { className: 'stats-bar', hidden: true },
    cpu.el,
    mem.el,
    disk.el,
    net.el,
    load.el,
    up.el,
  );

  return {
    el,
    update(s) {
      el.hidden = !s;
      if (!s) return;
      const show = (it: typeof cpu, on: boolean): boolean => ((it.el.hidden = !on), on);
      if (show(cpu, s.cpu !== undefined)) {
        cpu.text.textContent = `${s.cpu}%`;
        setMeter(cpu.meter, s.cpu!);
      }
      if (show(mem, !!s.memTotal)) {
        mem.text.textContent = `${formatSize(s.memUsed!)} / ${formatSize(s.memTotal!)}`;
        setMeter(mem.meter, Math.round((s.memUsed! / s.memTotal!) * 100));
      }
      if (show(disk, !!s.diskTotal)) {
        const pct = Math.round((s.diskUsed! / s.diskTotal!) * 100);
        disk.text.textContent = `${s.kind === 'linux' ? '/ ' : ''}${pct}%`;
        disk.el.title = `Disk${s.kind === 'linux' ? ' (/)' : ''}: ${formatSize(s.diskUsed!)} used of ${formatSize(s.diskTotal!)}`;
        setMeter(disk.meter, pct);
      }
      if (show(net, s.rx !== undefined))
        net.text.textContent = `↓ ${rate(s.rx!)}  ↑ ${rate(s.tx!)}`;
      if (show(load, s.load !== undefined)) load.text.textContent = `load ${s.load!.toFixed(2)}`;
      if (show(up, !!s.uptime)) up.text.textContent = formatUptime(s.uptime!);
    },
  };
}
