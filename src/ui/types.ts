export type UiMode = 'live';
export type AppPage = 'pools' | 'tasks' | 'hub';
export type ThemeMode = 'light' | 'dark';

export type GpuStrategy = 'worry_free' | 'economy';
export type TaskUrgency = 'urgent' | 'normal' | 'relaxed';
export type GpuCandidateId = 'T4' | 'L4' | 'A100_40' | 'A100_80' | 'H100' | 'G4';
export type VramTierGb = 16 | 24 | 40 | 80 | 96;

export type ProxyPoolStrategy = 'per_account' | 'fastest' | 'round_robin';

export interface ProxyNodeConfig {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
}

export interface ProxyNodeHealth {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  healthy: boolean;
  latencyMs: number | null;
  consecutiveFailures: number;
  successCount: number;
  failureCount: number;
  rateLimit429Count: number;
  cooldownUntil: string | null;
  lastCheckedAt: string | null;
  lastError: string | null;
}

export interface ProxyPoolSnapshot {
  enabled: boolean;
  strategy: ProxyPoolStrategy;
  totalCount: number;
  enabledCount: number;
  healthyCount: number;
  nodes: ProxyNodeHealth[];
}

export interface PluginConfig {
  proxyUrl: string;
  proxyEnabled: boolean;
  proxyPool?: ProxyNodeConfig[];
  proxyPoolStrategy?: ProxyPoolStrategy;
  uiMode: UiMode;
  pollIntervalSec: number;
  idleAlertMinutes: number;
  defaultKeepAlive?: boolean;
  persistentKeepAlive?: boolean;
  kernelKeepAlive?: boolean;
  raceNotifyDesktop?: boolean;
  raceNotifySound?: boolean;
  defaultStrategy: GpuStrategy;
  defaultUrgency: TaskUrgency;
}

export interface CcuInfo {
  currentBalance: number;
  consumptionRateHourly: number;
  assignmentsCount: number;
  eligibleGpus?: string[];
  eligibleTpus?: string[];
}

export interface ExpiringBatchSummary {
  remainingCu: number;
  grantedAt: string;
  expiresAt: string;
  daysLeft: number;
  trackedBatchCount: number;
}

export type AccountSyncState = 'fresh' | 'stale' | 'error' | 'frozen';
export type DriveAutoMountStatus = 'mounting' | 'mounted' | 'auth_required' | 'failed';
export type DetectedSubscriptionTier = 'Pro+' | 'Pro' | 'Free';

export interface AccountView {
  id: string;
  label: string;
  email: string;
  note: string;
  autoMountDrive?: boolean;
  frozen?: boolean;
  frozenAt?: string;
  activeGpuCount: number;
  rateLimited412?: boolean;
  eligibleGpus?: string[];
  eligibleTpus?: string[];
  detectedTier?: DetectedSubscriptionTier;
  expiringBatch: ExpiringBatchSummary | null;
  source: 'oauth' | 'imported';
  createdAt: string;
  hasLegacyLink: boolean;
  lockedByActiveGpu: boolean;
  status: 'ok' | 'error';
  syncState?: AccountSyncState;
  lastSyncedAt?: string;
  consecutiveFailures?: number;
  lastSyncError?: string;
  error?: string;
  ccu: CcuInfo | null;
}

export interface RuntimeResources {
  gpuName: string | null;
  vramUsedGb: number | null;
  vramTotalGb: number | null;
  gpuUtilPct: number | null;
  ramUsedGb: number | null;
  ramTotalGb: number | null;
  diskUsedGb: number | null;
  diskTotalGb: number | null;
  fetchedAt: string;
  stale?: boolean;
}

export type IdleReason = 'bare_idle' | 'vram_resident' | 'keepalive_idle' | 'ready_timeout';

export interface RuntimeView {
  endpoint: string;
  sessionName: string;
  isGhost: boolean;
  accountId: string;
  accountLabel: string;
  accountEmail: string;
  accelerator: string;
  machineShape: 'High-RAM' | 'Standard';
  region: string;
  proxyUrl: string;
  tokenExpiresInSeconds: number;
  leaseState?: 'ready' | 'in_use';
  reservedFor?: string | null;
  reservedUntil?: string | null;
  owner: string;
  ownerNote: string;
  lastExecutionAt: string | null;
  resources: RuntimeResources | null;
  // UI-tracked process state
  uptimeSec?: number;
  hourlyRate?: number;
  keepAliveEnabled?: boolean;
  lastHeartbeatSecAgo?: number | null;
  lastHeartbeatAt?: string | null;
  keepAliveError?: string | null;
  lastKernelPingAt?: string | null;
  kernelActionReason?: string | null;
  kernelPausedIdle?: boolean;
  daemonActive?: boolean;
  daemonPid?: number | null;
  watchdogHours?: number | null;
  logPath?: string;
  logLines?: string[];
  pidAlive?: boolean;
  keepConfirmed?: boolean;
  snoozeUntil?: string | null;
  idleMinutes?: number;
  idleThresholdMinutes?: number;
  idleReason?: IdleReason | null;
  kernelBusy?: boolean;
  lastKernelActivityAt?: string | null;
  driveMounted?: boolean;
  driveMountPath?: string | null;
  driveMountedAt?: string | null;
  driveAutoMountStatus?: DriveAutoMountStatus | null;
  driveAutoMountNote?: string | null;
  tunnels?: RuntimeTunnelView | null;
}

export type TunnelEndpointStatus = 'starting' | 'active' | 'reconnecting' | 'error' | 'stopped';

export interface RuntimeTunnelPortView {
  remotePort: number;
  localPort: number;
  label?: string;
  url: string;
  remoteListening?: boolean;
}

export interface RuntimeTunnelView {
  endpoint: string;
  accountId: string;
  status: TunnelEndpointStatus;
  ports: RuntimeTunnelPortView[];
  sshPid: number | null;
  reconnectCount: number;
  lastConnectedAt: string | null;
  lastError: string | null;
  updatedAt: string;
}

export interface TunnelOperationResult {
  ok: boolean;
  action: 'open' | 'close' | 'list' | 'stop_daemon';
  endpoint?: string;
  status?: TunnelEndpointStatus;
  ports?: RuntimeTunnelPortView[];
  endpoints?: RuntimeTunnelView[];
  daemonRunning: boolean;
  daemonPid: number | null;
  sshdListening?: boolean;
  forceClearedCount?: number;
  message: string;
  error?: string;
}

export interface DashboardAlert {
  id: string;
  severity: 'critical' | 'warning';
  code: 'GHOST_GPU' | 'IDLE_BURN' | 'ACCOUNT_ERROR';
  title: string;
  detail: string;
  accountId?: string;
  endpoint?: string;
}

export interface HfTokenPublicView {
  id: string;
  label: string;
  maskedToken: string;
  note?: string;
  username?: string;
  fullname?: string;
  tokenType?: 'fine-grained' | 'read' | 'write' | 'unknown';
  isDefault: boolean;
  lastVerifiedAt?: string;
  lastVerifyOk?: boolean;
  lastVerifyError?: string;
  createdAt: string;
  updatedAt: string;
}

export interface HubInjectionSettings {
  autoInjectOnExec: boolean;
  hfHomeDir: string;
  enableHfTransfer: boolean;
  defaultMirrorEndpoint: string;
}

export interface HubPublicSummary {
  totalTokens: number;
  verifiedCount: number;
  defaultTokenId?: string;
  defaultTokenLabel?: string;
  defaultUsername?: string;
  autoInjectOnExec: boolean;
  enableHfTransfer: boolean;
  hfHomeDir: string;
  defaultMirrorEndpoint: string;
}

export interface HubRuntimeSyncStatus {
  endpoint: string;
  sessionName: string;
  accelerator: string;
  accountId: string;
  hfInjectedAt: string | null;
  hfInjectedHash: string | null;
  synced: boolean;
}

export interface HubPublicState {
  tokens: HfTokenPublicView[];
  settings: HubInjectionSettings;
  summary: HubPublicSummary;
  runtimeSyncs?: HubRuntimeSyncStatus[];
}

export interface HubSyncResultItem {
  endpoint: string;
  ok: boolean;
  skipped?: boolean;
  tokenLabel?: string;
  username?: string;
  hfHome?: string;
  kernelId?: string;
  error?: string;
}

export interface DashboardSnapshot {
  protocolVersion?: number;
  serverBuildId?: string;
  pluginVersion?: string;
  updatePendingVersion?: string | null;
  proxyPoolStatus?: ProxyPoolSnapshot | null;
  mode: UiMode;
  config: PluginConfig;
  accounts: AccountView[];
  runtimes: RuntimeView[];
  tasks?: PoolTask[];
  hubSummary?: HubPublicSummary;
  alerts: DashboardAlert[];
  totals: {
    totalBalance: number;
    totalHourlyBurn: number;
    activeRuntimeCount: number;
    inUseCount: number;
    readyCount?: number;
    idleBurnCount: number;
    ghostCount: number;
  };
  syncSummary?: {
    freshCount: number;
    staleCount: number;
    errorCount: number;
    frozenCount?: number;
  };
  activeRace?: ActiveRaceState | null;
  activeRaces?: ActiveRaceState[];
  fetchedAt: string;
}

export type TaskStatus = 'queued' | 'running' | 'done' | 'failed';
export type TaskStepStatus = 'pending' | 'running' | 'done' | 'failed';

export interface PoolTaskStep {
  id: string;
  name: string;
  status: TaskStepStatus;
  note?: string;
  minVramGb?: number;
  assignedEndpoint?: string;
  assignedGpu?: string;
  estMinutes?: number;
}

export type AutoEtaSource = 'tqdm' | 'log' | 'steps' | 'progress' | 'history';

export interface TaskAutoEta {
  finishAt: string;
  remainingMinutes: number;
  lowMinutes: number;
  highMinutes: number;
  source: AutoEtaSource;
  confidence: number;
  computedAt: string;
}

export interface PoolTask {
  id: string;
  title: string;
  summary?: string;
  sourceAgent?: string;
  status: TaskStatus;
  progress: number;
  statusText?: string;
  assignedEndpoint?: string;
  assignedEndpoints?: string[];
  assignedGpu?: string;
  accountLabel?: string;
  estimatedMinutes?: number;
  estimatedFinishAt?: string;
  autoEta?: TaskAutoEta;
  steps: PoolTaskStep[];
  createdAt: string;
  startedAt?: string;
  updatedAt: string;
  finishedAt?: string;
}

export interface WonCardSummary {
  endpoint: string;
  sessionName: string;
  accountId: string;
  accountLabel: string;
  accelerator: string;
  machineShape: 'High-RAM' | 'Standard';
  vramGb: number | null;
  reservedFor?: string;
  reservedUntil?: string;
}

export interface ActiveRaceState {
  id: string;
  status: 'running' | 'cleaning' | 'completed' | 'stopped' | 'failed';
  minVramGb: VramTierGb;
  selectedSpecs?: GpuCandidateId[];
  tierLabel: string;
  targetCount: number;
  wonCount: number;
  backendSoundWonCount?: number;
  wonCards: WonCardSummary[];
  startedAt: string;
  updatedAt?: string;
  finishedAt?: string;
  totalAttempts: number;
  activeAccountCount: number;
  accountIds?: string[];
  accountLabels?: string[];
  owner?: string;
  ownerPid?: number;
  remote?: boolean;
  statusMessage: string;
  cleanupWarnings?: string[];
  stepId?: string;
  stepName?: string;
}

export interface DiscoveredLegacyAccount {
  idHint: string;
  dirPath: string;
  adcPath: string;
  sessionsPath: string | null;
  activeSessionNames: string[];
  alreadyImported: boolean;
  isReserved: boolean;
}

export interface ProxyConnectivityReport {
  proxyEnabled: boolean;
  proxyUrl: string;
  checkedAt: string;
  overallOk: boolean;
  probes: Array<{
    name: string;
    url: string;
    ok: boolean;
    status: number | null;
    latencyMs: number;
    error?: string;
  }>;
}

export type PluginInstallMode = 'portable' | 'dev-link' | 'source-checkout' | 'unknown';

export interface UpdateCheckResult {
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  repo: string;
  releaseTag: string | null;
  releaseName: string | null;
  releaseUrl: string | null;
  publishedAt: string | null;
  releaseNotes: string | null;
  assetName: string | null;
  assetSizeBytes: number | null;
  hasChecksum: boolean;
  installDir: string;
  installMode: PluginInstallMode;
  canAutoUpdate: boolean;
  autoUpdateBlockedReason: string | null;
  appliedVersion: string | null;
  restartRequired: boolean;
  serverBuildId?: string;
  diskVersion?: string | null;
  diskBuildId?: string | null;
  hotReloadSupported?: boolean;
  checkedAt: string;
  fromCache?: boolean;
  error?: string | null;
}

export interface UpdateApplyResult {
  updated: boolean;
  fromVersion: string;
  toVersion: string;
  releaseTag: string;
  releaseUrl: string | null;
  assetName: string;
  sha256: string;
  installDir: string;
  previousInstallMode: PluginInstallMode;
  restartRequired: boolean;
  hotReloadSupported?: boolean;
  hotReloadScheduled?: boolean;
  appliedAt: string;
  message: string;
}

export interface ReloadServerResult {
  reloading: boolean;
  supervised: boolean;
  previousVersion: string;
  diskVersion: string;
  previousBuildId: string;
  diskBuildId: string;
  pid?: number;
  message: string;
}

export type DriveMountStatus = 'mounted' | 'auth_required' | 'failed' | 'cancelled';

export interface DriveMountResult {
  ok: boolean;
  status: DriveMountStatus;
  endpoint: string;
  accountId: string;
  accountEmail?: string;
  mountPath: string;
  alreadyMounted?: boolean;
  myDriveExists?: boolean;
  sampleEntries?: string[];
  authSessionId?: string;
  authUrl?: string;
  expiresInSec?: number;
  retryable?: boolean;
  message: string;
  stdout?: string;
  stderr?: string;
  error?: string;
  durationMs: number;
}
