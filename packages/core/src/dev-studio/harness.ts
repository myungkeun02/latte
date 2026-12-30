/** Built-in Default Multi-Model Auto-Orchestration & Cross-Vendor Review Harness. */
import type { DevProjectRoles } from './dev-projects.js';
import { FAMILY_KO, modelFamily, type ModelFamily } from './external-hooks.js';
import { devModels, resolveDevModel, type DevModelOption, type DevModelsOpts, type RecommendedOrchestrationTeam, type Vendor } from './types.js';

const COORDINATOR_VENDORS: ReadonlySet<Vendor> = new Set<Vendor>(['claude', 'codex', 'opencode']);
const BACKEND_FAMILIES: readonly ModelFamily[] = ['openai', 'deepseek', 'google', 'moonshot', 'alibaba', 'xai', 'opencode', 'anthropic'];
const REVIEW_FAMILIES: readonly ModelFamily[] = ['google', 'openai', 'deepseek', 'anthropic', 'moonshot', 'alibaba', 'xai', 'opencode'];

const isCoordinatorCandidate = (m: DevModelOption): boolean => COORDINATOR_VENDORS.has(m.vendor) || /^claude-/i.test(m.id);
const claudeTier = (id: string, mod: string, sonnet: number): number =>
  id === 'claude:opus' ? 100 : (mod.includes('opus') || id.includes('opus')) ? 96 : (id === 'claude:sonnet' || mod.includes('sonnet')) ? sonnet : (id === 'claude:haiku' || mod.includes('haiku')) ? 50 : 75;
const isNamed = (m: DevModelOption, defId: string) => Boolean(m.model.trim()) && m.id.toLowerCase() !== defId;

function coordinatorScore(m: DevModelOption): number {
  if (!isCoordinatorCandidate(m)) return -1;
  const id = m.id.toLowerCase(), mod = m.model.toLowerCase();
  if (m.vendor === 'claude') return claudeTier(id, mod, 82);
  if (m.vendor === 'codex') return isNamed(m, 'codex:default') ? 90 : 84;
  if (m.vendor === 'opencode') {
    if (!isNamed(m, 'opencode:default')) return 60;
    return /gpt-/i.test(mod) ? 78 : /deepseek-v4\.1-flash|deepseek-v4-pro/i.test(mod) ? 74 : /haiku/i.test(mod) ? 52 : 70;
  }
  return 40;
}

function uiScore(m: DevModelOption): number {
  const id = m.id.toLowerCase(), mod = m.model.toLowerCase();
  if (m.vendor === 'claude') return claudeTier(id, mod, 86);
  if (m.vendor === 'agy') {
    if (/claude-opus/i.test(mod)) return 92;
    if (/claude-sonnet/i.test(mod)) return 82;
    if (id === 'agy:gemini-4-neon-high') return 78;
    if (id === 'agy:gemini-4-neon-xhigh') return 76;
    return !/orchestrator/i.test(mod) ? (/gemini-.*-(high|xhigh)/i.test(mod) ? 72 : /gemini-/i.test(mod) ? 64 : 54) : 54;
  }
  if (m.vendor === 'codex') return isNamed(m, 'codex:default') ? 68 : 64;
  if (m.vendor === 'opencode') return !isNamed(m, 'opencode:default') ? 46 : /gpt-/i.test(mod) ? 62 : /claude/i.test(mod) ? 58 : 56;
  return 35;
}

function familyRepresentativeScore(m: DevModelOption, family: ModelFamily): number {
  const id = m.id.toLowerCase(), mod = m.model.toLowerCase(), oc = m.vendor === 'opencode';
  switch (family) {
    case 'anthropic':
      return id === 'claude:opus' ? 100 : m.vendor === 'claude' && mod.includes('opus') ? 96 : m.vendor === 'agy' && /claude-opus/i.test(mod) ? 90
        : id === 'claude:sonnet' || (m.vendor === 'claude' && mod.includes('sonnet')) ? 85 : m.vendor === 'agy' && /claude-sonnet/i.test(mod) ? 80
        : m.vendor === 'claude' && mod.includes('haiku') ? 65 : 55;
    case 'openai':
      return m.vendor === 'codex' ? (isNamed(m, 'codex:default') ? 100 : 92) : oc && /gpt-(?:[6-9]|\d{2,})/i.test(mod) ? 86 : oc && /gpt-/i.test(mod) ? 82 : 70;
    case 'google':
      if (id === 'agy:gemini-4-neon-high') return 100;
      if (id === 'agy:gemini-4-neon-xhigh') return 96;
      if (m.vendor === 'agy' && !/orchestrator/i.test(mod)) return /gemini-.*-high/i.test(mod) ? 90 : /gemini-.*-xhigh/i.test(mod) ? 88 : /gemini-.*-medium/i.test(mod) ? 82 : 75;
      return m.vendor === 'gemini' ? 70 : oc ? 68 : 60;
    case 'deepseek':
      return id === 'opencode:opencode-go/deepseek-v4.1-flash' ? 100 : oc && /deepseek-v4-pro/i.test(mod) ? 95 : id === 'deepseek:deepseek-flash' ? 92 : id === 'deepseek:deepseek-reasoner' ? 90 : oc && /deepseek/i.test(mod) ? 85 : 80;
    case 'moonshot':
      return oc && /kimi-k3\.1-pro/i.test(mod) ? 100 : oc && /kimi/i.test(mod) ? 92 : m.vendor === 'kimi' && m.model.trim() ? 88 : 80;
    case 'alibaba':
      return oc && /qwen4-max/i.test(mod) ? 100 : oc && /qwen/i.test(mod) ? 90 : 80;
    case 'xai':
      return oc && /grok-4\.7/i.test(mod) ? 100 : oc && /grok/i.test(mod) ? 90 : 80;
    default:
      return oc && /glm-5/i.test(mod) ? 90 : oc && /minimax/i.test(mod) ? 85 : oc && isNamed(m, 'opencode:default') ? 75 : 50;
  }
}

function pickBest<T>(items: readonly T[], scoreFn: (item: T) => number): T | undefined {
  let best: T | undefined, bestScore = -Infinity;
  for (const item of items) { const sc = scoreFn(item); if (sc > bestScore) { bestScore = sc; best = item; } }
  return best;
}

export interface RecommendOrchestrationRolesOpts extends DevModelsOpts {
  userHome?: string;
  unhealthyVendors?: ReadonlySet<string> | readonly string[];
  rateLimitedVendors?: ReadonlySet<string> | readonly string[];
}

/** Recommends cross-vendor orchestration roles while excluding unhealthy or rate-limited vendors when healthy options exist. */
export function recommendOrchestrationRoles(models?: readonly DevModelOption[], opts?: RecommendOrchestrationRolesOpts): DevProjectRoles {
  const seen = new Set<string>();
  const deduped = (models !== undefined ? models : devModels(opts?.userHome, opts)).filter((m) => m?.id && !seen.has(m.id) && (seen.add(m.id), true));
  if (!deduped.length) return { coordinator: 'claude:opus', ui: ['claude:opus'], backend: ['claude:opus'], review: ['claude:opus'] };

  const hasNamedOc = deduped.some((m) => m.vendor === 'opencode' && isNamed(m, 'opencode:default'));
  const basePool = hasNamedOc ? deduped.filter((m) => m.id !== 'opencode:default') : deduped;
  const avoid = new Set([...(opts?.unhealthyVendors ?? []), ...(opts?.rateLimitedVendors ?? [])].map((v) => v.trim().toLowerCase()).filter(Boolean));
  const healthy = avoid.size ? basePool.filter((m) => !avoid.has(m.vendor.toLowerCase()) && !avoid.has(m.id.toLowerCase()) && !avoid.has(modelFamily(m.id))) : basePool;
  const pool = healthy.length ? healthy : basePool;

  const byFamily = new Map<ModelFamily, DevModelOption[]>();
  for (const m of pool) { const fam = modelFamily(m.id); (byFamily.get(fam) ?? byFamily.set(fam, []).get(fam)!).push(m); }
  const bestByFamily = new Map<ModelFamily, DevModelOption>();
  for (const [fam, list] of byFamily) { const best = pickBest(list, (m) => familyRepresentativeScore(m, fam)); if (best) bestByFamily.set(fam, best); }

  const coordOption = pickBest(pool.filter(isCoordinatorCandidate), coordinatorScore) ?? pickBest(pool, uiScore) ?? pool[0]!;
  const coordinator = coordOption.id, coordFam = modelFamily(coordinator);
  const uiOption = pickBest(pool, uiScore) ?? coordOption, uiFam = modelFamily(uiOption.id);

  const backend: string[] = [];
  for (const fam of BACKEND_FAMILIES) {
    if (fam === uiFam) continue;
    const rep = bestByFamily.get(fam);
    if (rep && !backend.includes(rep.id) && backend.push(rep.id) >= 3) break;
  }
  if (!backend.length) {
    const alt = pickBest(pool.filter((m) => m.id !== uiOption.id), (m) => {
      const id = m.id.toLowerCase();
      return id === 'claude:sonnet' || id.includes('sonnet') ? 95 : id.includes('pro') || id.includes('high') ? 85 : id.includes('flash') || id.includes('medium') ? 75 : id.includes('haiku') ? 60 : 70;
    });
    backend.push(alt ? alt.id : coordinator);
  }

  const available = [...REVIEW_FAMILIES.filter((f) => bestByFamily.has(f)), ...[...bestByFamily.keys()].filter((f) => !REVIEW_FAMILIES.includes(f))];
  const nonCoord = available.filter((f) => f !== coordFam);
  const ordered = nonCoord.length ? [...nonCoord.slice(0, 3), ...(bestByFamily.has(coordFam) ? [coordFam] : []), ...nonCoord.slice(3)] : available;
  const review = [...new Set(ordered.map((f) => bestByFamily.get(f)?.id).filter((id): id is string => Boolean(id)))];
  if (!review.length) review.push(coordinator);
  return { coordinator, ui: [uiOption.id], backend, review };
}

export const recommendOrchestrationTeam = (models?: readonly DevModelOption[], opts?: RecommendOrchestrationRolesOpts): RecommendedOrchestrationTeam =>
  ({ ...recommendOrchestrationRoles(models, opts) });

export const crossFamilyReviewerFor = (implementerModelId: string, reviewModels: readonly string[]): string | undefined => {
  const implFamily = modelFamily(implementerModelId);
  return reviewModels.find((m) => modelFamily(m) !== implFamily);
};

const formatModelEntry = (modelId: string): string => {
  const m = resolveDevModel(modelId), fam = modelFamily(m.id);
  return `${m.id} (${FAMILY_KO[fam] ?? fam}/${fam})`;
};

/** Concise Korean coordinator harness instructions injected into standalone root sessions when `autoOrchestrate !== false`. */
export function defaultCoordinatorBlock(roles: DevProjectRoles, opts: {
  hasAside?: boolean; currentModel?: string; worktree?: boolean;
  /** `formatLattePrinciplesBlock` output of the session's repo. */
  principlesBlock?: string;
  /** One-line Shift-Left gate state or reminder (e.g. `ShiftLeftReport.summary`). */
  gatesSummary?: string;
} = {}): string {
  const listStr = (ids: readonly string[]) => (ids.length ? ids : [roles.coordinator]).map(formatModelEntry).join(', ');
  const uiPrimary = roles.ui[0] ?? roles.coordinator, backendPrimary = roles.backend[0] ?? roles.coordinator;
  const hasCrossFamily = new Set([roles.coordinator, ...roles.ui, ...roles.backend, ...roles.review].map(modelFamily)).size >= 2;
  const reviewRule = hasCrossFamily
    ? '3. 모든 구현 작업 뒤에는 구현 모델과 **다른 회사(model family) 모델**로 `role: "review"` 교차 검토 작업을 의존성(`deps`)으로 반드시 붙여 서로 검수하게 한다(구현자와 같은 회사 모델 금지; 교차 검토 목록에서 구현자와 다른 회사 모델을 선택).'
    : '3. 현재 단일 회사 모델만 설치되어 있으므로, 구현 완료 뒤에는 `consult_agent` 도구로 독립 검토를 받거나 빌드·테스트를 직접 실행해 철저히 자체 검증한다(추가 AI CLI를 설치하면 자동으로 다른 회사 모델 간 교차 검토가 활성화된다).';
  const webTool = opts.hasAside === true
    ? '`aside` CLI(우선) 또는 내장 `browser_qa` / `browser_show`(오른쪽 브라우저 패널)'
    : opts.hasAside === false
      ? '내장 `browser_qa`(헤드리스 Chromium) 또는 `browser_show`(오른쪽 브라우저 패널)'
      : '`aside` CLI(설치된 경우) 또는 내장 `browser_qa` / `browser_show`(오른쪽 브라우저 패널)';
  const principles = opts.principlesBlock?.trim(), gates = opts.gatesSummary?.trim();
  const asideSuffix = opts.hasAside === false ? '(이 호스트에는 `aside` CLI가 미설치)' : '';

  return [
    '## 기본 멀티모델 자동 오케스트레이션 지침',
    '',
    '### 추천 멀티모델 팀 배정표',
    `- 지휘자(coordinator): ${formatModelEntry(roles.coordinator)}`,
    `- 화면/UI(ui): ${listStr(roles.ui)}`,
    `- 백엔드·구현(backend): ${listStr(roles.backend)}`,
    `- 교차 검토(review): ${listStr(roles.review)}`,
    '',
    '### 오케스트레이션 규칙',
    '1. 단순 질문이나 파일 1개 수준의 작은 확인·수정은 하위 세션을 띄우지 않고 직접 처리한다.',
    `2. 기능 구현·리팩터링·복합 작업은 \`orchestrate_plan\` MCP 도구로 작업을 쪼개 **서로 다른 모델의 하위 세션**으로 병렬 위임한다(화면/UI 작업은 \`${uiPrimary}\`, 백엔드·구현 작업은 \`${backendPrimary}\` 등 역할별 목록[${roles.backend.join(', ') || backendPrimary}]에 고르게 배정).`,
    reviewRule,
    '명세가 필요하면 `formalize`(읽기 전용), 성능 개선에는 `perf`(전후 측정 후 타사 블라인드 검수)를 쓴다. 검수 2회 후에도 통과하지 못하면 오너에게 결정을 요청한다.',
    '4. 교차 검토에서 지적된 사항은 `worker_send`로 원래 구현 하위 세션에 돌려보내 수정·재검증하고, 전체 테스트 통과 후 메인 세션에서 최종 정리·보고한다.',
    '5. `orchestrate_plan` 호출 후 이번 턴을 마치면 모든 하위 작업 완료 시 AX가 집계 결과로 자동 깨워 준다.',
    `6. 자율 QA(웹): 웹/프론트엔드 변경은 ${webTool}로 직접 열어 렌더링·동작과 스크린샷을 확인한 뒤 완료 보고한다${asideSuffix}.`,
    '7. 자율 QA(iOS/SwiftUI): iOS·SwiftUI 변경은 `sim_boot`, `xcodebuild test`, `sim_screenshot`으로 iOS 시뮬레이터에서 빌드·테스트·화면을 시각적으로 검증한 뒤 완료 보고한다.',
    '8. 이미지·로고 자동 생성(Nano Banana 3): 사용자가 이미지·로고·앱 아이콘·배너·일러스트 생성이나 편집을 요청하면 임의 SVG나 텍스트 설명으로 대체하지 말고 내장 `generate_image` MCP 도구(Nano Banana 3)를 자동으로 호출해 생성하고, 반환된 파일 경로를 Markdown 이미지(`![설명](경로)`)로 응답에 포함해 화면에 바로 렌더링되게 한다.',
    ...(principles ? ['', principles] : []),
    ...(gates ? ['', '### Shift-Left 게이트', `PR을 열기 전에 저장소의 불변식 검사(\`.latte/gates.json\`)를 통과시킨다. ${gates}`] : []),
  ].join('\n');
}
