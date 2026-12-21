/**
 * Core domain and wire types for @ax-devstudio/latte ("Dev Latte").
 * Native AppEvent shapes only (message, card, card_closed, notice).
 */

export type Effect = 'read' | 'write' | 'send' | 'delete' | 'merge' | 'execute';

export interface Choice { id: string; label: string }
export interface CardOption { id: string; label: string; tone?: 'primary' | 'danger' | 'neutral' }
export interface CardSelectChoice { id: string; label: string; description?: string }
export interface CardSelect { id: string; placeholder?: string; min?: number; max?: number; choices: CardSelectChoice[] }
export interface CardFormField { id: string; label: string; value?: string; multiline?: boolean; required?: boolean }
export interface CardForm { id: string; title: string; fields: CardFormField[] }
export interface Link { label: string; url: string }
export interface ReplyRef { seq: number; name: string; text: string }
export interface RichSection { heading: string; body: string }
export interface StructuredCardItem { label: string; detail: string; date?: string | null }
export interface StructuredCard { kind: 'timeline' | 'comparison' | 'checklist'; title: string; items: StructuredCardItem[] }

export interface AppEventBase {
  seq: number;
  at: string;
  channel?: string;
  author?: { id: string; name: string };
  links?: Link[];
  devSession?: string;
  workId?: string;
  proactive?: boolean;
  kind?: string;
  urgent?: boolean;
  pushTitle?: string;
}

export interface MessageAttachment {
  id: string;
  name: string;
  contentType: string;
  size?: number;
  url: string;
  kind?: 'image' | 'file';
}

export interface MessageEvent extends AppEventBase {
  type: 'message';
  role: 'assistant' | 'owner';
  text: string;
  attachments?: MessageAttachment[];
  fallbackText?: string;
  sections?: RichSection[];
  structuredCard?: StructuredCard;
  choices?: Choice[];
  nextActions?: string[];
  replyTo?: ReplyRef;
  model?: string;
  clientId?: string;
}

export type DecisionCardKind = 'pr_merge' | 'permission' | 'choice' | 'free_text' | 'confirm';

export interface CardRememberOffer {
  label: string;
  detail?: string;
  key?: string;
  value?: string;
  scope?: 'global' | 'project';
  project?: string;
}

export interface CardEvent extends AppEventBase {
  type: 'card';
  cardId: string;
  cardKind: DecisionCardKind;
  summary: string;
  effects: Effect[];
  effectLabels: string[];
  note?: string;
  expiresAt: string;
  options?: CardOption[];
  selects?: CardSelect[];
  form?: CardForm;
  freeText?: boolean;
  remember?: CardRememberOffer;
  prUrl?: string;
  attentionId?: string;
}

export type CardState = 'open' | 'approved' | 'denied' | 'expired' | 'closed' | 'edit';

export interface CardClosedEvent extends AppEventBase {
  type: 'card_closed';
  cardId: string;
  state: Exclude<CardState, 'open'>;
  answer?: string;
  remembered?: boolean;
}

export interface NoticeEvent extends AppEventBase {
  type: 'notice';
  text: string;
  level?: 'info' | 'warn' | 'error';
  choices?: Choice[];
  nextActions?: string[];
}

export type AppEvent = MessageEvent | CardEvent | CardClosedEvent | NoticeEvent;

export type NewAppEvent =
  | Omit<MessageEvent, 'seq' | 'at'>
  | Omit<CardEvent, 'seq' | 'at'>
  | Omit<CardClosedEvent, 'seq' | 'at'>
  | Omit<NoticeEvent, 'seq' | 'at'>;

export type CardAnswerBody =
  | { decision: 'approve' | 'deny' | 'merge' | 'hold' | 'edit'; remember?: boolean }
  | { option: string; remember?: boolean }
  | { select: { id: string; values: string[] }; remember?: boolean }
  | { form: { id: string; fields: Record<string, string> }; remember?: boolean }
  | { text: string; remember?: boolean };

export interface StoredCard {
  cardId: string;
  seq: number;
  cardKind: DecisionCardKind;
  state: CardState;
  event: CardEvent;
  answer?: string;
  remembered?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface MemoryFact {
  id: string;
  scope: 'global' | 'project';
  project?: string;
  key: string;
  value: string;
  source: 'user' | 'rule' | 'inferred';
  createdAt: string;
  updatedAt: string;
}

export type DevWorkPhase =
  | 'planning' | 'discussing' | 'shipping' | 'waiting_owner'
  | 'needs_owner' | 'done' | 'failed' | 'stopped';

export type DevWorkTerminalPhase = 'done' | 'failed' | 'stopped';

export const TERMINAL_WORK_PHASES: ReadonlySet<DevWorkPhase> = new Set(['done', 'failed', 'stopped']);
export const ACTIVE_WORK_PHASES: ReadonlySet<DevWorkPhase> = new Set(['planning', 'discussing', 'shipping', 'waiting_owner']);
export const RUNNING_WORK_PHASES: ReadonlySet<DevWorkPhase> = new Set(['planning', 'discussing', 'shipping']);

export interface DevWork {
  id: string;
  sessionId: string;
  project: string;
  title: string;
  task: string;
  members: string[];
  discuss: boolean;
  phase: DevWorkPhase;
  detail: string;
  prUrl?: string;
  ref?: string;
  steers: string[];
  createdAt: string;
  updatedAt: string;
}

export type ProactiveStatus = 'pending' | 'sent' | 'dropped';

export interface ProactivePrCardSpec {
  prUrl: string;
  prNumber: number;
  title: string;
  project?: string;
}

export interface ProactiveQueueItem {
  key: string;
  kind: string;
  topic?: string;
  urgent: boolean;
  text: string;
  nextActions?: string[];
  devSession?: string;
  workId?: string;
  cardId?: string;
  prCard?: ProactivePrCardSpec;
  level?: 'info' | 'warn' | 'error';
  pushTitle?: string;
  status: ProactiveStatus;
  reason?: string;
  createdAt: string;
  notBefore?: string;
  sentAt?: string;
}

export interface AskedTopic {
  topic: string;
  question: string;
  askedAt: string;
  answeredAt?: string;
  count: number;
}

export interface LatteAskAnswer {
  id: string;
  state: 'working' | 'done';
  text?: string;
  more?: string[];
  card?: boolean;
  room?: boolean;
  failed?: boolean;
  sessionId?: string;
  kind?: string;
  steered?: boolean;
}

export const ASK_TEXT_MAX = 4000;
export const ASK_CONTEXT_MAX = 6000;
