export const MANAGED_CONFIG_PATHS = [
  'monitoring-managed/prometheus.yml',
  'monitoring-managed/grafana/dashboards/observer-managed.json',
  'monitoring-managed/compose.observer-managed.yml',
] as const

export const SUPPORTED_DASHBOARD_METRICS = {
  host_cpu_percent: { title: 'Host CPU usage', unit: 'percent', query: '100 * (1 - avg(rate(node_cpu_seconds_total{mode="idle"}[5m])))' },
  host_memory_percent: { title: 'Host memory usage', unit: 'percent', query: '100 * (1 - node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes)' },
  disk_free_bytes: { title: 'Filesystem free space', unit: 'bytes', query: 'node_filesystem_avail_bytes{mountpoint="/host",fstype!~"tmpfs|overlay"}' },
  scrape_targets_up: { title: 'Scrape targets', unit: 'short', query: 'up' },
  model_calls_24h: { title: 'Model calls · 24h', unit: 'short', query: 'sum by (model, operation, outcome) (increase(gde_llm_calls_total[24h]))' },
  model_errors_24h: { title: 'Model errors · 24h', unit: 'short', query: 'sum by (model, operation) (increase(gde_llm_calls_total{outcome="error"}[24h]))' },
} as const

export const MANAGED_RELEASE = {
  schemaVersion: 1,
  images: {
    prometheus: 'prom/prometheus:v3.10.0',
    grafana: 'grafana/grafana:12.4.0',
    nodeExporter: 'prom/node-exporter:v1.10.2',
  },
  services: ['prometheus','grafana','node-exporter','observer'],
  targets: ['prometheus:9090','node-exporter:9100','api:3000','observer:3100'],
  datasourceUid: 'prometheus',
} as const
