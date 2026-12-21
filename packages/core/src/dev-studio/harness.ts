/**
 * Built-in Default Multi-Model Auto-Orchestration & Cross-Vendor Review Harness.
 *
 * Dynamically inspects the host's live model catalog (`devModels()`) to recommend
 * distinct-vendor model roles (`coordinator`, `ui`, `backend`, `review`) and builds
 * concise Korean coordinator instructions injected into root coordinator-capable sessions
 * even when no project has been manually created or linked.
 */
import type { DevProjectRoles } from './dev-projects.js';
import { FAMILY_KO, modelFamily, type ModelFamily } from './external-hooks.js';
import {
  devModels,
  resolveDevModel,
  type DevModelOption,
  type DevModelsOpts,
  type RecommendedOrchestrationTeam,
  type Vendor,
} from './types.js';

const COORDINATOR_VENDOR_SET: ReadonlySet<Vendor> = new Set<Vendor>(['claude', 'codex', 'opencode']);

const BACKEND_FAMILY_PRIORITY: readonly ModelFamily[] = [
  'openai',
  'deepseek',
  'google',
  'moonshot',
  'alibaba',
  'xai',
  'opencode',
  'anthropic',
];

const REVIEW_FAMILY_PRIORITY: readonly ModelFamily[] = [
  'google',
  'openai',
  'deepseek',
  'anthropic',
  'moonshot',
  'alibaba',
  'xai',
  'opencode',
];

function isCoordinatorCandidate(m: DevModelOption): boolean {
  return COORDINATOR_VENDOR_SET.has(m.vendor) || /^claude-/i.test(m.id);
}

function coordinatorScore(m: DevModelOption): number {
  if (!isCoordinatorCandidate(m)) return -1;
  const id = m.id.toLowerCase();
  const model = m.model.toLowerCase();
  if (m.vendor === 'claude') {
    if (id === 'claude:opus') return 100;
    if (model.includes('opus') || id.includes('opus')) return 96;
    if (id === 'claude:sonnet' || model.includes('sonnet')) return 82;
    if (id === 'claude:haiku' || model.includes('haiku')) return 50;
    return 75;
  }
  if (m.vendor === 'codex') {
    return m.model.trim() && id !== 'codex:default' ? 90 : 84;
  }
  if (m.vendor === 'opencode') {
    if (id === 'opencode:default' || !m.model.trim()) return 60;
    if (/gpt-/i.test(model)) return 78;
    if (/deepseek-v4\.1-flash|deepseek-v4-pro/i.test(model)) return 74;
    if (/haiku/i.test(model)) return 52;
    return 70;
  }
  return 40;
}

function uiScore(m: DevModelOption): number {
  const id = m.id.toLowerCase();
  const model = m.model.toLowerCase();
  if (m.vendor === 'claude') {
    if (id === 'claude:opus') return 100;
    if (model.includes('opus') || id.includes('opus')) return 96;
    if (id === 'claude:sonnet' || model.includes('sonnet')) return 86;
    if (id === 'claude:haiku' || model.includes('haiku')) return 50;
    return 75;
  }
  if (m.vendor === 'agy') {
    if (/claude-opus/i.test(model)) return 92;
    if (/claude-sonnet/i.test(model)) return 82;
    if (id === 'agy:gemini-4-neon-high') return 78;
    if (id === 'agy:gemini-4-neon-xhigh') return 76;
    if (/gemini-.*-(high|xhigh)/i.test(model) && !/orchestrator/i.test(model)) return 72;
    if (/gemini-/i.test(model) && !/orchestrator/i.test(model)) return 64;
    return 54;
  }
  if (m.vendor === 'codex') {
    return m.model.trim() && id !== 'codex:default' ? 68 : 64;
  }
  if (m.vendor === 'opencode') {
    if (id === 'opencode:default' || !m.model.trim()) return 46;
    if (/gpt-/i.test(model)) return 62;
    if (/claude/i.test(model)) return 58;
    return 56;
  }
  return 35;
}

function familyRepresentativeScore(m: DevModelOption, family: ModelFamily): number {
  const id = m.id.toLowerCase();
  const model = m.model.toLowerCase();
  switch (family) {
    case 'anthropic':
      if (id === 'claude:opus') return 100;
      if (m.vendor === 'claude' && model.includes('opus')) return 96;
      if (m.vendor === 'agy' && /claude-opus/i.test(model)) return 90;
      if (id === 'claude:sonnet' || (m.vendor === 'claude' && model.includes('sonnet'))) return 85;
      if (m.vendor === 'agy' && /claude-sonnet/i.test(model)) return 80;
      if (m.vendor === 'claude' && model.includes('haiku')) return 65;
      return 55;
    case 'openai':
      if (m.vendor === 'codex' && m.model.trim() && id !== 'codex:default') return 100;
      if (m.vendor === 'codex') return 92;
      if (m.vendor === 'opencode' && /gpt-(?:[6-9]|\d{2,})/i.test(model)) return 86;
      if (m.vendor === 'opencode' && /gpt-/i.test(model)) return 82;
      return 70;
    case 'google':
      if (id === 'agy:gemini-4-neon-high') return 100;
      if (id === 'agy:gemini-4-neon-xhigh') return 96;
      if (m.vendor === 'agy' && /gemini-.*-high/i.test(model) && !/orchestrator/i.test(model)) return 90;
      if (m.vendor === 'agy' && /gemini-.*-xhigh/i.test(model) && !/orchestrator/i.test(model)) return 88;
      if (m.vendor === 'agy' && /gemini-.*-medium/i.test(model) && !/orchestrator/i.test(model)) return 82;
      if (m.vendor === 'agy' && !/orchestrator/i.test(model)) return 75;
      if (m.vendor === 'gemini') return 70;
      if (m.vendor === 'opencode') return 68;
      return 60;
    case 'deepseek':
      if (id === 'opencode:opencode-go/deepseek-v4.1-flash') return 100;
      if (m.vendor === 'opencode' && /deepseek-v4-pro/i.test(model)) return 95;
      if (id === 'deepseek:deepseek-flash') return 92;
      if (id === 'deepseek:deepseek-reasoner') return 90;
      if (m.vendor === 'opencode' && /deepseek/i.test(model)) return 85;
      return 80;
    case 'moonshot':
      if (m.vendor === 'opencode' && /kimi-k3\.1-pro/i.test(model)) return 100;
      if (m.vendor === 'opencode' && /kimi/i.test(model)) return 92;
      if (m.vendor === 'kimi' && m.model.trim()) return 88;
      return 80;
    case 'alibaba':
      if (m.vendor === 'opencode' && /qwen4-max/i.test(model)) return 100;
      if (m.vendor === 'opencode' && /qwen/i.test(model)) return 90;
      return 80;
    case 'xai':
      if (m.vendor === 'opencode' && /grok-4\.7/i.test(model)) return 100;
      if (m.vendor === 'opencode' && /grok/i.test(model)) return 90;
      return 80;
    case 'opencode':
    default:
      if (m.vendor === 'opencode' && /glm-5/i.test(model)) return 90;
      if (m.vendor === 'opencode' && /minimax/i.test(model)) return 85;
      if (m.vendor === 'opencode' && m.model.trim() && id !== 'opencode:default') return 75;
      return 50;
  }
}

function pickBest<T>(items: readonly T[], scoreFn: (item: T) => number): T | undefined {
  let best: T | undefined;
  let bestScore = -Infinity;
  for (const item of items) {
    const sc = scoreFn(item);
    if (sc > bestScore) {
      bestScore = sc;
      best = item;
    }
  }
  return best;
}

export interface RecommendOrchestrationRolesOpts extends DevModelsOpts {
  userHome?: string;
  /** Vendors, model families, or model IDs currently unhealthy/unavailable to avoid when healthy alternatives exist. */
  unhealthyVendors?: ReadonlySet<string> | readonly string[];
  /** Vendors, model families, or model IDs currently rate-limited to avoid when healthy alternatives exist. */
  rateLimitedVendors?: ReadonlySet<string> | readonly string[];
}

/**
 * Dynamically recommends multi-model orchestration roles (`coordinator`, `ui`, `backend`, `review`)
 * from the installed/available `DevModelOption` catalog, maximizing cross-vendor diversity while
 * excluding unhealthy or rate-limited vendors whenever healthy alternatives exist.
 */
export function recommendOrchestrationRoles(
  models?: readonly DevModelOption[],
  opts?: RecommendOrchestrationRolesOpts,
): DevProjectRoles {
  const source = models !== undefined ? models : devModels(opts?.userHome, opts);
  const deduped: DevModelOption[] = [];
  const seen = new Set<string>();
  for (const m of source) {
    if (!m?.id || seen.has(m.id)) continue;
    seen.add(m.id);
    deduped.push(m);
  }
  if (!deduped.length) {
    return {
      coordinator: 'claude:opus',
      ui: ['claude:opus'],
      backend: ['claude:opus'],
      review: ['claude:opus'],
    };
  }

  // Drop generic `opencode:default` placeholder whenever concrete named `opencode:*` models exist.
  const hasNamedOpenCode = deduped.some((m) => m.vendor === 'opencode' && m.id !== 'opencode:default' && Boolean(m.model.trim()));
  const basePool = hasNamedOpenCode ? deduped.filter((m) => m.id !== 'opencode:default') : deduped;

  const avoid = new Set<string>();
  for (const v of opts?.unhealthyVendors ?? []) {
    const clean = v.trim().toLowerCase();
    if (clean) avoid.add(clean);
  }
  for (const v of opts?.rateLimitedVendors ?? []) {
    const clean = v.trim().toLowerCase();
    if (clean) avoid.add(clean);
  }
  const healthyPool = avoid.size
    ? basePool.filter((m) => !avoid.has(m.vendor.toLowerCase()) && !avoid.has(m.id.toLowerCase()) && !avoid.has(modelFamily(m.id)))
    : basePool;
  const pool = healthyPool.length > 0 ? healthyPool : basePool;

  // Group best representative per distinct model family.
  const byFamily = new Map<ModelFamily, DevModelOption[]>();
  for (const m of pool) {
    const fam = modelFamily(m.id);
    const list = byFamily.get(fam) ?? [];
    list.push(m);
    byFamily.set(fam, list);
  }
  const bestByFamily = new Map<ModelFamily, DevModelOption>();
  for (const [fam, list] of byFamily) {
    const best = pickBest(list, (m) => familyRepresentativeScore(m, fam));
    if (best) bestByFamily.set(fam, best);
  }

  // 1. Coordinator: strongest coordinator-capable flagship (Claude Opus > Codex flagship > Claude Sonnet > OpenCode flagship).
  const coordCandidates = pool.filter(isCoordinatorCandidate);
  const coordOption = pickBest(coordCandidates, coordinatorScore) ?? pickBest(pool, uiScore) ?? pool[0]!;
  const coordinator = coordOption.id;
  const coordinatorFamily = modelFamily(coordinator);

  // 2. UI: Claude Opus / strongest UI model available.
  const uiOption = pickBest(pool, uiScore) ?? coordOption;
  const ui = [uiOption.id];
  const uiFamily = modelFamily(uiOption.id);

  // 3. Backend: up to 3 complementary models from distinct families other than UI's family.
  const backend: string[] = [];
  for (const fam of BACKEND_FAMILY_PRIORITY) {
    if (fam === uiFamily) continue;
    const rep = bestByFamily.get(fam);
    if (rep && !backend.includes(rep.id)) {
      backend.push(rep.id);
      if (backend.length >= 3) break;
    }
  }
  if (!backend.length) {
    // 1-family catalog: pick a complementary tier within the same family (e.g. claude:sonnet) if available, else coordinator.
    const sameFamOthers = pool.filter((m) => m.id !== uiOption.id);
    const alt = pickBest(sameFamOthers, (m) => {
      const id = m.id.toLowerCase();
      if (id === 'claude:sonnet' || id.includes('sonnet')) return 95;
      if (id.includes('pro') || id.includes('high')) return 85;
      if (id.includes('flash') || id.includes('medium')) return 75;
      if (id.includes('haiku')) return 60;
      return 70;
    });
    backend.push(alt ? alt.id : coordinator);
  }

  // 4. Review: ordered list covering ALL available distinct model families, placing cross-family reviewers
  //    ahead of the coordinator's own family so `review[0]` is always a different vendor when 2+ families exist.
  const availableOrdered = REVIEW_FAMILY_PRIORITY.filter((f) => bestByFamily.has(f));
  for (const f of bestByFamily.keys()) {
    if (!availableOrdered.includes(f)) availableOrdered.push(f);
  }
  const nonCoord = availableOrdered.filter((f) => f !== coordinatorFamily);
  const orderedReviewFamilies: ModelFamily[] = nonCoord.length
    ? [
        ...nonCoord.slice(0, 3),
        ...(bestByFamily.has(coordinatorFamily) ? [coordinatorFamily] : []),
        ...nonCoord.slice(3),
      ]
    : availableOrdered;

  const review: string[] = [];
  for (const fam of orderedReviewFamilies) {
    const rep = bestByFamily.get(fam);
    if (rep && !review.includes(rep.id)) {
      review.push(rep.id);
    }
  }
  if (!review.length) review.push(coordinator);

  return { coordinator, ui, backend, review };
}

/** Convenience wrapper returning the JSON-serializable `RecommendedOrchestrationTeam` summary shape. */
export function recommendOrchestrationTeam(
  models?: readonly DevModelOption[],
  opts?: RecommendOrchestrationRolesOpts,
): RecommendedOrchestrationTeam {
  const { coordinator, ui, backend, review } = recommendOrchestrationRoles(models, opts);
  return { coordinator, ui, backend, review };
}

/** Picks the first reviewer from `reviewModels` belonging to a different model family than `implementerModelId`. */
export function crossFamilyReviewerFor(
  implementerModelId: string,
  reviewModels: readonly string[],
): string | undefined {
  const implFamily = modelFamily(implementerModelId);
  return reviewModels.find((m) => modelFamily(m) !== implFamily);
}

function formatModelEntry(modelId: string): string {
  const m = resolveDevModel(modelId);
  const fam = modelFamily(m.id);
  const famKo = FAMILY_KO[fam] ?? fam;
  return `${m.id} (${famKo}/${fam})`;
}

/**
 * Concise Korean coordinator harness instructions injected into standalone root sessions
 * (without a linked project) whenever `autoOrchestrate !== false`.
 */
export function defaultCoordinatorBlock(
  roles: DevProjectRoles,
  opts: { hasAside?: boolean; currentModel?: string; worktree?: boolean } = {},
): string {
  const uiList = roles.ui.length ? roles.ui.map(formatModelEntry).join(', ') : formatModelEntry(roles.coordinator);
  const backendList = roles.backend.length ? roles.backend.map(formatModelEntry).join(', ') : formatModelEntry(roles.coordinator);
  const reviewList = roles.review.length ? roles.review.map(formatModelEntry).join(', ') : formatModelEntry(roles.coordinator);
  const uiPrimary = roles.ui[0] ?? roles.coordinator;
  const backendPrimary = roles.backend[0] ?? roles.coordinator;

  const distinctFamilies = new Set<ModelFamily>([
    modelFamily(roles.coordinator),
    ...roles.ui.map(modelFamily),
    ...roles.backend.map(modelFamily),
    ...roles.review.map(modelFamily),
  ]);
  const hasCrossFamily = distinctFamilies.size >= 2;

  const reviewRule = hasCrossFamily
    ? '3. 모든 구현 작업 뒤에는 구현 모델과 **다른 회사(model family) 모델**로 `role: "review"` 교차 검토 작업을 의존성(`deps`)으로 반드시 붙여 서로 검수하게 한다(구현자와 같은 회사 모델 금지; 교차 검토 목록에서 구현자와 다른 회사 모델을 선택).'
    : '3. 현재 단일 회사 모델만 설치되어 있으므로, 구현 완료 뒤에는 `consult_agent` 도구로 독립 검토를 받거나 빌드·테스트를 직접 실행해 철저히 자체 검증한다(추가 AI CLI를 설치하면 자동으로 다른 회사 모델 간 교차 검토가 활성화된다).';

  const webQaHint = opts.hasAside === true
    ? '웹/프론트엔드 변경은 `aside` CLI(우선) 또는 내장 `browser_qa` / `browser_show`(오른쪽 브라우저 패널)로 직접 열어 렌더링·동작과 스크린샷을 확인한 뒤 완료 보고한다.'
    : opts.hasAside === false
      ? '웹/프론트엔드 변경은 내장 `browser_qa`(헤드리스 Chromium) 또는 `browser_show`(오른쪽 브라우저 패널)로 직접 열어 렌더링·동작과 스크린샷을 확인한 뒤 완료 보고한다(이 호스트에는 `aside` CLI가 미설치).'
      : '웹/프론트엔드 변경은 `aside` CLI(설치된 경우) 또는 내장 `browser_qa` / `browser_show`(오른쪽 브라우저 패널)로 직접 열어 렌더링·동작과 스크린샷을 확인한 뒤 완료 보고한다.';

  const lines: string[] = [
    '## 기본 멀티모델 자동 오케스트레이션 지침',
    '',
    '### 추천 멀티모델 팀 배정표',
    `- 지휘자(coordinator): ${formatModelEntry(roles.coordinator)}`,
    `- 화면/UI(ui): ${uiList}`,
    `- 백엔드·구현(backend): ${backendList}`,
    `- 교차 검토(review): ${reviewList}`,
    '',
    '### 오케스트레이션 규칙',
    '1. 단순 질문이나 파일 1개 수준의 작은 확인·수정은 하위 세션을 띄우지 않고 직접 처리한다.',
    `2. 기능 구현·리팩터링·복합 작업은 \`orchestrate_plan\` MCP 도구로 작업을 쪼개 **서로 다른 모델의 하위 세션**으로 병렬 위임한다(화면/UI 작업은 \`${uiPrimary}\`, 백엔드·구현 작업은 \`${backendPrimary}\` 등 역할별 목록[${roles.backend.join(', ') || backendPrimary}]에 고르게 배정).`,
    reviewRule,
    '4. 교차 검토에서 지적된 사항은 `worker_send`로 원래 구현 하위 세션에 돌려보내 수정·재검증하고, 전체 테스트 통과 후 메인 세션에서 최종 정리·보고한다.',
    '5. `orchestrate_plan` 호출 후 이번 턴을 마치면 모든 하위 작업 완료 시 AX가 집계 결과로 자동 깨워 준다.',
    `6. 자율 QA(웹): ${webQaHint}`,
    '7. 자율 QA(iOS/SwiftUI): iOS·SwiftUI 변경은 `sim_boot`, `xcodebuild test`, `sim_screenshot`으로 iOS 시뮬레이터에서 빌드·테스트·화면을 시각적으로 검증한 뒤 완료 보고한다.',
    '8. 이미지·로고 자동 생성(Nano Banana 3): 사용자가 이미지·로고·앱 아이콘·배너·일러스트 생성이나 편집을 요청하면 임의 SVG나 텍스트 설명으로 대체하지 말고 내장 `generate_image` MCP 도구(Nano Banana 3)를 자동으로 호출해 생성하고, 반환된 파일 경로를 Markdown 이미지(`![설명](경로)`)로 응답에 포함해 화면에 바로 렌더링되게 한다.',
  ];
  return lines.join('\n');
}
