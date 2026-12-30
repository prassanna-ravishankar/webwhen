export type TaskStatus = "pending" | "running" | "success" | "retrying" | "failed" | "cancelled";
export type TaskState = "active" | "paused" | "completed";
export type NotificationChannelType = "email" | "webhook";
export type NotificationDeliveryStatus = "success" | "failed" | "retrying";

/**
 * Embedded execution summary returned with tasks.
 * Subset of TaskExecution with only fields needed for status calculation.
 */
export interface TaskExecutionSummary {
  id: string;
  notification: string | null;
  started_at: string;
  completed_at: string | null;
  status: TaskStatus;
  result: ExecutionResult | null;
  grounding_sources: GroundingSource[] | null;
}

export interface Task {
  id: string;
  user_id: string;
  name: string;
  search_query: string;
  condition_description: string;
  state: TaskState;

  last_known_state: Record<string, unknown> | null;

  // Latest execution reference
  last_execution_id: string | null;
  last_execution: TaskExecutionSummary | null;

  // Next scheduled check (persisted in DB, set by agent)
  next_run: string | null;

  created_at: string;
  updated_at: string | null;
  // Notification channels
  notification_channels: NotificationChannelType[];
  notification_email: string | null;
  webhook_url: string | null;

  // Shareable tasks fields
  is_public: boolean;
  view_count: number;
  subscriber_count: number;
  forked_from_task_id: string | null;

  // Connectors attached to this task (toolkit slugs, e.g. "notion", "linear").
  // Re-resolved to active connections at each run — dropped silently if a
  // referenced slug is no longer ACTIVE. See design memo §4, §10.1.
  attached_connector_slugs: string[];
}

/**
 * Payload type for creating a new task.
 * Includes fields that are only used during creation and not returned in Task.
 */
export interface TaskCreatePayload {
  name?: string;
  search_query: string;
  condition_description: string;
  state: TaskState;
  run_immediately?: boolean;  // Execute task immediately after creation
  notifications?: NotificationConfig[];  // Notification configurations (optional)
  attached_connector_slugs?: string[];
}

/** Mirrored from the backend and guarded by backend/tests/test_frontend_contract.py. */
export type ConnectionStatus =
  | "INITIALIZING"
  | "INITIATED"
  | "ACTIVE"
  | "FAILED"
  | "EXPIRED"
  | "INACTIVE";

/** One supported toolkit — response shape from GET /connectors/available. */
export interface AvailableToolkit {
  slug: string;
  display_name: string;
  description: string;
}

/** One user's connection to one toolkit — response shape from GET /connectors. */
export interface UserConnection {
  toolkit_slug: string;
  display_name: string;
  status: ConnectionStatus | null;
  status_reason: string | null;
  connected_at: string | null;
  last_used_at: string | null;
}

export interface GroundingSource {
  url: string;
  title?: string;
}

export interface ActivityStep {
  tool: string;
  detail: string;
  connector_slug?: string;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
  };
}

export interface ExecutionResult {
  evidence?: string;
  notification?: string;
  sources?: GroundingSource[];
  confidence?: number;
  next_run?: string;
  activity?: ActivityStep[];
  metadata?: {
    changed: boolean;
    current_state: Record<string, unknown> | null;
  };
}

/**
 * Returns the display text for an execution result.
 * Prefers notification (user-facing) over evidence (agent reasoning).
 */
export function getResultDisplayText(result: ExecutionResult | null | undefined): string | undefined {
  return result?.notification || result?.evidence;
}

export interface TaskExecution {
  id: string;
  task_id: string;
  status: TaskStatus;
  started_at: string;
  completed_at: string | null;
  result: ExecutionResult | null;
  notification: string | null;
  grounding_sources: GroundingSource[];
  error_message: string | null;
  internal_error?: string | null;     // Full technical error (intended for admin views)
  error_category?: string | null;     // Error classification
  retry_count?: number;               // Retry attempt number
}

export interface FeedExecution extends TaskExecution {
  task_name: string;
  task_search_query: string | null;
  task_is_public: boolean;
  task_user_id: string;
}

export interface User {
  id: string;
  email: string;
  username: string | null;
  has_seen_welcome?: boolean;
  created_at: string;
}

export interface AuthState {
  user: User | null;
  token: string | null;
  isAuthenticated: boolean;
}

export interface TaskTemplate {
  id: string;
  name: string;
  description: string;
  category: string;
  icon?: string;
  search_query: string;
  condition_description: string;
  state: TaskState;
  created_at: string;
  updated_at: string | null;
}

/**
 * Response from the /api/v1/tasks/suggest endpoint
 * AI-generated task configuration from natural language
 */
// Notification System Types

/**
 * Notification configuration for task creation
 * Matches backend NotificationConfig model
 */
export interface NotificationConfig {
  type: "email" | "webhook";
  // Email fields
  address?: string;
  template?: string;
  // Webhook fields
  url?: string;
  method?: string;
  headers?: Record<string, string>;
}

/**
 * Simplified notification channel for UI selection
 */
export interface NotificationChannel {
  type: NotificationChannelType;
  email?: string; // For email channel
  webhookUrl?: string; // For webhook channel
  useDefault?: boolean; // Use user-level defaults
}

/**
 * User-level webhook configuration
 */
export interface WebhookConfig {
  url: string | null;
  secret: string | null;
  enabled: boolean;
}

/**
 * Email verification state
 */
export interface EmailVerification {
  email: string;
  code: string;
  expiresAt: string;
  attemptsLeft: number;
}

/**
 * Webhook delivery record
 */
export interface WebhookDelivery {
  id: string;
  task_id: string;
  execution_id: string;
  webhook_url: string;
  status: NotificationDeliveryStatus;
  http_status_code: number | null;
  response_body: string | null;
  error_message: string | null;
  attempts: number;
  next_retry_at: string | null;
  created_at: string;
  updated_at: string | null;
}

/**
 * Email notification send record
 */
export interface NotificationSend {
  id: string;
  user_id: string;
  task_id: string;
  execution_id: string;
  notification_type: NotificationChannelType;
  recipient: string; // email address or webhook URL
  status: NotificationDeliveryStatus;
  error_message: string | null;
  created_at: string;
}

/**
 * API key for programmatic access
 */
export interface ApiKey {
  id: string;
  user_id: string;
  key_prefix: string;
  name: string;
  created_at: string;
  last_used_at: string | null;
  is_active: boolean;
}

/**
 * API Key creation response (includes full key once)
 */
export interface CreateApiKeyResponse {
  key: string; // Full key shown only once
  key_info: ApiKey;
}
