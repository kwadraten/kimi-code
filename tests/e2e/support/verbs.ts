import { realpathSync } from 'node:fs';
import { join } from 'node:path';

import type { TestHome } from '@moonshot-ai/testkit/fixtures';
import type { TodoItem } from '@moonshot-ai/testkit/model';

import type { Recording } from './replay';

export const SURFACES = ['tui'] as const;

export type InteractiveSurface = (typeof SURFACES)[number];

export const ALL_SURFACES = [...SURFACES, 'print'] as const;

export type Surface = (typeof ALL_SURFACES)[number];

export type Platform = 'darwin' | 'linux' | 'win32';

export const VARIANTS = { 'kitty-keyboard': 'tui', regular: 'tui', dom: 'tui' } as const satisfies Readonly<Record<string, Surface>>;

export type Variant = keyof typeof VARIANTS;

interface VerbSpec {
  readonly on: readonly Surface[];
  readonly unavailableOn?: Readonly<Partial<Record<Platform, string>>>;
  readonly checksInterface: boolean;
  readonly bySession?: true;
}

const ONLY_FOR_COMMANDS = 'Only kimi -p is a command that the user types, pipes and scripts in a shell; the terminal UI is an interface that stays open.';
const NO_INTERFACE_IN_PRINT = 'kimi -p shows no interface: it prints one answer and ends, so the user has only the command line, its output and its exit code.';

const WINDOWS_CONSOLE = {
  unavailableOn: { linux: 'This action needs the Windows console.', darwin: 'This action needs the Windows console.' },
} as const;

export const VERBS = {
  pasteWindowsImage: { on: ['tui'], ...WINDOWS_CONSOLE, checksInterface: false },
  expectWindowsConsoleRestored: { on: ['tui'], ...WINDOWS_CONSOLE, checksInterface: true },
  send: { on: ['tui'], checksInterface: false },
  pasteImage: { on: ['tui'], unavailableOn: {
      win32: 'On Windows the terminal UI reads images only through the native clipboard module, and a test cannot stand in for it without taking over the real clipboard.',
    }, checksInterface: false },
  mention: { on: ['tui'], checksInterface: false },
  mentionBy: { on: ['tui'], checksInterface: false },
  editQueued: { on: ['tui'], checksInterface: false },
  discardDraft: { on: ['tui'], checksInterface: false },
  interrupt: { on: ['tui'], checksInterface: false },
  openSessionList: { on: ['tui'], checksInterface: false },
  leaveSessionList: { on: ['tui'], checksInterface: true },
  approveByClick: { on: ['tui'], checksInterface: false },
  scrollBack: { on: ['tui'], checksInterface: true },
  scrollDown: { on: ['tui'], checksInterface: true },
  expectWindowTitle: { on: ['tui'], checksInterface: true },
  lookAway: { on: ['tui'], checksInterface: false },
  lookBack: { on: ['tui'], checksInterface: false },
  expectNotifications: { on: ['tui'], checksInterface: true },
  queue: { on: ['tui'], checksInterface: false },
  queueSkill: { on: ['tui'], checksInterface: false },
  steer: { on: ['tui'], checksInterface: false },
  steerImage: { on: ['tui'], checksInterface: false },
  queueImage: { on: ['tui'], checksInterface: false },
  steerQueued: { on: ['tui'], checksInterface: false },
  expectQueued: { on: ['tui'], checksInterface: true },
  background: { on: ['tui'], checksInterface: false },
  expectTask: { on: ['tui'], checksInterface: true },
  setSwarmMode: { on: ['tui'], checksInterface: false },
  stopTask: { on: ['tui'], checksInterface: false },
  approve: { on: ['tui'], checksInterface: false },
  reject: { on: ['tui'], checksInterface: false },
  rejectWithFeedback: { on: ['tui'], checksInterface: false },
  expectApproval: { on: ['tui'], checksInterface: true },
  approvePlan: { on: ['tui'], checksInterface: false },
  revisePlan: { on: ['tui'], checksInterface: false },
  expectPlanReview: { on: ['tui'], checksInterface: true },
  answer: { on: ['tui'], checksInterface: false },
  answerSeveral: { on: ['tui'], checksInterface: false },
  answerEach: { on: ['tui'], checksInterface: false },
  answerOther: { on: ['tui'], checksInterface: false },
  dismissQuestion: { on: ['tui'], checksInterface: false },
  setPermissionMode: { on: ['tui'], checksInterface: false },
  usePermissionShortcut: { on: ['tui'], checksInterface: true },
  stop: { on: ['tui'], checksInterface: false },
  expectStopped: { on: ['tui'], checksInterface: true },
  waitIdle: { on: ['tui'], checksInterface: false },
  expectContextUsage: { on: ['tui'], checksInterface: true },
  expectRetrying: { on: ['tui'], checksInterface: true },
  expectTool: { on: ['tui'], checksInterface: true },
  expectReply: { on: ['tui'], checksInterface: true },
  expectNotice: { on: ['tui'], checksInterface: true },
  expectError: { on: ['tui'], checksInterface: true },
  expectAbsent: { on: ['tui'], checksInterface: false },
  restart: { on: ['tui'], checksInterface: false, bySession: true },
  restartDuringTurn: { on: ['tui'], checksInterface: false, bySession: true },
  undo: { on: ['tui'], checksInterface: false },
  recallPrevious: { on: ['tui'], checksInterface: false },
  recallNext: { on: ['tui'], checksInterface: false },
  submit: { on: ['tui'], checksInterface: false },
  expectComposer: { on: ['tui'], checksInterface: true },
  typeInComposer: { on: ['tui'], checksInterface: false },
  pressInComposer: { on: ['tui'], checksInterface: false },
  pasteBlock: { on: ['tui'], checksInterface: false },
  selectInComposer: { on: ['tui'], checksInterface: false },
  expectCaret: { on: ['tui'], checksInterface: true },
  relaunch: { on: ['tui'], checksInterface: false, bySession: true },
  newSession: { on: ['tui'], checksInterface: false },
  renameSession: { on: ['tui'], checksInterface: true },
  newWorktreeSession: { on: ['tui'], checksInterface: false },
  switchWorktree: { on: ['tui'], checksInterface: true },
  deleteWorktree: { on: ['tui'], checksInterface: true },
  fork: { on: ['tui'], checksInterface: false },
  deleteSession: { on: ['tui'], checksInterface: false },
  expectSessions: { on: ['tui'], checksInterface: true },
  sendPasted: { on: ['tui'], checksInterface: false },
  compact: { on: ['tui'], checksInterface: false },
  startCompaction: { on: ['tui'], checksInterface: false },
  compactDuringTurn: { on: ['tui'], checksInterface: false },
  resize: { on: ['tui'], checksInterface: false },
  expectTranscript: { on: ['tui'], checksInterface: true },
  exit: { on: ['tui'], checksInterface: false },
  expectTerminalRestored: { on: ['tui'], checksInterface: true },
  openSession: { on: ['tui'], checksInterface: false },
  openBrokenSession: { on: ['tui'], checksInterface: true },
  searchSession: { on: ['tui'], checksInterface: false },
  reload: { on: ['tui'], checksInterface: false },
  init: { on: ['tui'], checksInterface: false },
  useSkill: { on: ['tui'], checksInterface: false },
  switchModel: { on: ['tui'], checksInterface: false },
  switchModelDuringTurn: { on: ['tui'], checksInterface: false },
  switchModelForSession: { on: ['tui'], checksInterface: true },
  setSubagentModel: { on: ['tui'], checksInterface: false },
  setThinkingEffort: { on: ['tui'], checksInterface: false },
  installPlugin: { on: ['tui'], checksInterface: false },
  setPluginEnabled: { on: ['tui'], checksInterface: false },
  uninstallPlugin: { on: ['tui'], checksInterface: false },
  authorizeMcp: { on: ['tui'], checksInterface: true },
  addDir: { on: ['tui'], checksInterface: false },
  runShell: { on: ['tui'], checksInterface: false },
  expectShellOutput: { on: ['tui'], checksInterface: true },
  setPlanMode: { on: ['tui'], checksInterface: false },
  expectModes: { on: ['tui'], checksInterface: true },
  btw: { on: ['tui'], checksInterface: false },
  btwDuringTurn: { on: ['tui'], checksInterface: false },
  startGoal: { on: ['tui'], checksInterface: false },
  controlGoal: { on: ['tui'], checksInterface: false },
  expectGoal: { on: ['tui'], checksInterface: true },
  expectTodos: { on: ['tui'], checksInterface: true },
  sendWhileInUse: { on: ['tui'], checksInterface: true },
  retrySend: { on: ['tui'], checksInterface: false },
  retryStillInUse: { on: ['tui'], checksInterface: true },
  takeOver: { on: ['tui'], checksInterface: true },
  signIn: { on: ['tui'], checksInterface: false },
  signOut: { on: ['tui'], checksInterface: false },
  logOutOfProvider: { on: ['tui'], checksInterface: false },
  typeCommand: { on: ['print'], checksInterface: false },
  pressCtrlC: { on: ['print'], checksInterface: false },
  expectOnTerminal: { on: ['print'], checksInterface: true },
  expectNotOnTerminal: { on: ['print'], checksInterface: false },
  expectStartedProcess: { on: ['print'], checksInterface: false },
  expectExitCode: { on: ['print'], checksInterface: true },
} as const satisfies Readonly<Record<string, VerbSpec>>;

export type Verb = keyof typeof VERBS;

export const VERB_NAMES = Object.keys(VERBS) as readonly Verb[];

export type SurfacesOf<V extends Verb> = (typeof VERBS)[V]['on'][number];

export function verbSpec(verb: Verb): VerbSpec {
  return VERBS[verb];
}

export function verbOn(verb: Verb, surface: Surface): boolean {
  return verbSpec(verb).on.includes(surface);
}

export function unavailableReason(verb: Verb, platform: string): string | undefined {
  const reasons: Readonly<Partial<Record<string, string>>> = verbSpec(verb).unavailableOn ?? {};
  return reasons[platform];
}

export function absenceReason(surface: Surface): string {
  return surface === 'print' ? NO_INTERFACE_IN_PRINT : ONLY_FOR_COMMANDS;
}

type FileToolName = 'Read' | 'Edit' | 'Write';

export type ToolName = FileToolName | 'Bash' | 'AskUserQuestion' | 'TaskOutput';

export type WaitOutcome = 'finished' | 'interrupted' | 'timed out';

export type ToolStatus = 'done' | 'failed' | 'rejected' | 'running';

interface FileToolExpectation {
  readonly name: FileToolName;
  readonly target: string;
  readonly status: Exclude<ToolStatus, 'running'>;
}

interface QuestionExpectation {
  readonly name: 'AskUserQuestion';
  readonly target: string;
  readonly status: 'done';
}

interface RejectedCommandExpectation {
  readonly name: 'Bash';
  readonly target: string;
  readonly status: 'rejected';
}

interface EndedCommandExpectation {
  readonly name: 'Bash';
  readonly target: string;
  readonly status: 'done' | 'failed';
  readonly output?: string;
}

interface RunningCommandExpectation {
  readonly name: 'Bash';
  readonly target: string;
  readonly status: 'running';
  readonly output: string;
}

interface RunningWaitExpectation {
  readonly name: 'TaskOutput';
  readonly status: 'running';
}

interface EndedWaitExpectation {
  readonly name: 'TaskOutput';
  readonly status: 'done';
  readonly outcome: WaitOutcome;
}

export type WaitExpectation = RunningWaitExpectation | EndedWaitExpectation;

export type TargetedToolExpectation = FileToolExpectation | QuestionExpectation | RejectedCommandExpectation | EndedCommandExpectation | RunningCommandExpectation;

export type ToolExpectation = TargetedToolExpectation | WaitExpectation;

export function waitOutcome(expectation: WaitExpectation): WaitOutcome | undefined {
  return expectation.status === 'done' ? expectation.outcome : undefined;
}

export function wantedOutput(expectation: ToolExpectation): string | undefined {
  return 'output' in expectation ? expectation.output : undefined;
}

export function describeTool(expectation: ToolExpectation): string {
  if (expectation.name === 'TaskOutput') {
    const outcome = waitOutcome(expectation);
    return outcome === undefined ? 'TaskOutput still waiting' : `TaskOutput that ended ${outcome === 'finished' ? 'when a task finished' : outcome}`;
  }
  const output = wantedOutput(expectation);
  const printed = output === undefined ? '' : ` and output ${JSON.stringify(output)}`;
  return `${expectation.name} on ${JSON.stringify(expectation.target)} with status ${expectation.status}${printed}`;
}

const FORK_TITLE = 'Fork: ';
const IMPORTED_TITLE = '[imported] ';

export function firstPromptOf(title: string): string {
  if (title.startsWith(FORK_TITLE)) return firstPromptOf(title.slice(FORK_TITLE.length));
  return title.startsWith(IMPORTED_TITLE) ? title.slice(IMPORTED_TITLE.length) : title;
}

export type TaskStatus = 'running' | 'done' | 'failed' | 'stopped';

export interface TaskExpectation {
  readonly description: string;
  readonly status: TaskStatus;
  readonly output?: string;
}

export type ApprovalToolName = Exclude<ToolName, 'Read' | 'AskUserQuestion' | 'TaskOutput'>;

export const QUESTION_PENDING = 'a question is pending; answer it with answer() or dismissQuestion() first';

export const APPROVAL_PENDING = 'an approval is pending; answer it with approve() or reject() first';

export const PLAN_REVIEW_PENDING = 'a plan review is pending; answer it with approvePlan() or revisePlan() first';

export interface ChangedLines {
  readonly added: readonly string[];
  readonly removed: readonly string[];
}

interface CommandOrWriteApproval {
  readonly name: Exclude<ApprovalToolName, 'Edit'>;
  readonly target: string;
  readonly from?: string;
}

interface EditApproval {
  readonly name: 'Edit';
  readonly target: string;
  readonly from?: string;
  readonly added?: readonly string[];
  readonly removed?: readonly string[];
}

export type ApprovalExpectation = CommandOrWriteApproval | EditApproval;

export const APPROVAL_SUBAGENT = 'sub agent · ';

export const LONGEST_SUBAGENT_NAME = 40;

export function wantedChanges(expectation: ApprovalExpectation): ChangedLines {
  return expectation.name === 'Edit' ? { added: expectation.added ?? [], removed: expectation.removed ?? [] } : { added: [], removed: [] };
}

export function wrongSubagent(wanted: string, shown: string | undefined): string {
  return `it does not say that it comes from the sub agent ${JSON.stringify(wanted)}: ${shown === undefined ? 'it names no sub agent' : `it names ${JSON.stringify(shown)}`}`;
}

export function describeApproval(expectation: ApprovalExpectation): string {
  const { added, removed } = wantedChanges(expectation);
  const lines = [...added.map((line) => `+${JSON.stringify(line)}`), ...removed.map((line) => `-${JSON.stringify(line)}`)];
  return `${expectation.name} on ${JSON.stringify(expectation.target)}${lines.length === 0 ? '' : ` changing ${lines.join(' ')}`}`;
}

export function missingChanges(expectation: ApprovalExpectation, shown: ChangedLines): string[] {
  const { added, removed } = wantedChanges(expectation);
  return [
    ...added.filter((line) => !shown.added.includes(line)).map((line) => `${JSON.stringify(line)} as an added line`),
    ...removed.filter((line) => !shown.removed.includes(line)).map((line) => `${JSON.stringify(line)} as a removed line`),
  ];
}

export function describeChanges({ added, removed }: ChangedLines): string {
  const lines = [...removed.map((line) => `- ${line}`), ...added.map((line) => `+ ${line}`)];
  return lines.length === 0 ? '(no changed lines)' : lines.join('\n');
}

function slashed(path: string): string {
  return path.replaceAll('\\', '/');
}

export function namesFile(shown: string, target: string, workspace: string): boolean {
  if (shown === target || shown.endsWith(` ${target}`)) return true;
  const roots = [workspace, realpathSync.native(workspace)];
  return roots.some((root) => slashed(shown).endsWith(slashed(join(root, target))));
}

export interface ApproveOptions {
  readonly for: 'session';
}

export type SwitchChoice = 'compact' | 'continue' | 'cancel';

export interface SwitchOptions<Choice extends SwitchChoice = SwitchChoice> {
  readonly asks: { readonly says: string; readonly choose: Choice };
}

export type PermissionMode = 'manual' | 'yolo' | 'auto';

export type WindowSize = 'normal' | 'narrow' | 'tall' | 'small';
export type PlanModeState = 'on' | 'off';

export type SwarmModeState = 'on' | 'off';

export type TakeOverAnswer = { readonly refusedBecause: string } | { readonly stopsTasks: readonly string[] } | { readonly keepsTasks: readonly string[] };

export type SessionMode = Exclude<PermissionMode, 'manual'> | 'plan' | 'swarm';
export type GoalAction = 'pause' | 'resume' | 'cancel';
export type GoalControl = 'button' | 'command';
export type GoalState = 'active' | 'paused' | 'blocked' | 'none';

export type SignInEnding = 'signed-in' | 'declined' | 'cancelled';

export type { TodoItem };

export type TodoStatus = TodoItem['status'];

export function describeTodos(todos: readonly TodoItem[]): string {
  return todos.length === 0 ? 'no to-do list' : `the to-do list ${todos.map(({ title, status }) => `${JSON.stringify(title)} ${status}`).join(', ')}`;
}

export const PERMISSION_MODE_NAMES: Readonly<Record<PermissionMode, string>> = {
  manual: 'Always Ask',
  yolo: 'Ask When Needed',
  auto: 'Never Ask',
};

export interface Control<T> {
  readonly against: T;
}

export type ComposerKey = 'left' | 'right' | 'up' | 'down' | 'backspace';

export interface CaretExpectation {
  readonly before: string;
  readonly after: string;
  readonly outOfView?: string;
}

export interface CommandEffects {
  readonly newSessions?: number;
  readonly continues?: true;
}

interface VerbSignatures {
  send(text: string): Promise<void>;
  expectWindowsConsoleRestored(): Promise<void>;
  pasteWindowsImage(text: string, width: number, height: number): Promise<void>;
  pasteImage(path: string, text: string): Promise<void>;
  mention(path: string, text: string): Promise<void>;
  mentionBy(typed: string, path: string, text: string): Promise<void>;
  editQueued(text: string, addition: string): Promise<void>;
  discardDraft(draft: string): Promise<void>;
  interrupt(): Promise<void>;
  openSessionList(): Promise<void>;
  leaveSessionList(): Promise<void>;
  approveByClick(): Promise<void>;
  scrollBack(text: string): Promise<void>;
  scrollDown(text: string): Promise<void>;
  expectWindowTitle(title: string): Promise<void>;
  lookAway(): Promise<void>;
  lookBack(): Promise<void>;
  expectNotifications(count: number): Promise<void>;
  queue(text: string): Promise<void>;
  queueSkill(name: string, args?: string, entry?: 'picked' | 'typed', file?: string): Promise<void>;
  steer(text: string): Promise<void>;
  steerImage(path: string, text: string): Promise<void>;
  queueImage(path: string, text: string): Promise<void>;
  steerQueued(): Promise<void>;
  expectQueued(text: string): Promise<void>;
  background(): Promise<void>;
  expectTask(expectation: TaskExpectation, control?: Control<readonly string[]>): Promise<void>;
  setSwarmMode(state: SwarmModeState): Promise<void>;
  stopTask(description: string): Promise<void>;
  approve(options?: ApproveOptions): Promise<void>;
  reject(): Promise<void>;
  rejectWithFeedback(feedback: string): Promise<void>;
  expectApproval(expectation: ApprovalExpectation): Promise<void>;
  approvePlan(approach?: string): Promise<void>;
  revisePlan(feedback: string): Promise<void>;
  expectPlanReview(text: string, control?: Control<readonly string[]>): Promise<void>;
  answer(option: string): Promise<void>;
  answerSeveral(options: readonly string[]): Promise<void>;
  answerEach(options: readonly string[]): Promise<void>;
  answerOther(text: string): Promise<void>;
  dismissQuestion(): Promise<void>;
  setPermissionMode(mode: PermissionMode): Promise<void>;
  usePermissionShortcut(mode: 'auto' | 'yolo', decision: 'confirm' | 'cancel'): Promise<void>;
  stop(): Promise<void>;
  expectStopped(): Promise<void>;
  waitIdle(): Promise<void>;
  expectContextUsage(tokens: number): Promise<void>;
  expectRetrying(attempt: number): Promise<void>;
  expectTool(expectation: ToolExpectation): Promise<void>;
  expectReply(text: string): Promise<void>;
  expectNotice(text: string): Promise<void>;
  expectError(text: string): Promise<void>;
  expectAbsent(text: string): Promise<void>;
  restart(): Promise<void>;
  restartDuringTurn(): Promise<void>;
  undo(prompt?: string): Promise<void>;
  recallPrevious(): Promise<void>;
  recallNext(): Promise<void>;
  submit(text: string): Promise<void>;
  expectComposer(text: string): Promise<void>;
  typeInComposer(text: string): Promise<void>;
  pressInComposer(key: ComposerKey, times?: number): Promise<void>;
  pasteBlock(text: string): Promise<void>;
  selectInComposer(text: string): Promise<void>;
  expectCaret(expectation: CaretExpectation): Promise<void>;
  relaunch(how: Relaunch): Promise<void>;
  newSession(): Promise<void>;
  renameSession(title: string): Promise<void>;
  newWorktreeSession(): Promise<void>;
  switchWorktree(name: string): Promise<void>;
  deleteWorktree(choice: 'keep' | 'delete', uncommittedFiles: number): Promise<void>;
  fork(): Promise<void>;
  deleteSession(title: string): Promise<void>;
  expectSessions(titles: readonly string[], control?: Control<readonly string[]>): Promise<void>;
  sendPasted(pasted: string, question: string): Promise<void>;
  compact(instruction?: string): Promise<void>;
  startCompaction(): Promise<void>;
  compactDuringTurn(instruction?: string): Promise<void>;
  resize(size: WindowSize): Promise<void>;
  expectTranscript(text: string, expectedCount?: 0 | 1): Promise<void>;
  exit(): Promise<void>;
  expectTerminalRestored(): Promise<void>;
  openSession(title: string): Promise<void>;
  openBrokenSession(title: string, problem: string): Promise<void>;
  searchSession(query: string, title: string, open?: 'click' | 'keyboard', firstPrompt?: string): Promise<void>;
  reload(): Promise<void>;
  init(): Promise<void>;
  useSkill(name: string, args?: string): Promise<void>;
  switchModel(name: string, options?: SwitchOptions): Promise<void>;
  switchModelDuringTurn(name: string): Promise<void>;
  switchModelForSession(name: string): Promise<void>;
  setSubagentModel(name: string): Promise<void>;
  setThinkingEffort(effort: string, options?: SwitchOptions<'continue' | 'cancel'>): Promise<void>;
  installPlugin(name: string, options?: InstallPluginOptions): Promise<void>;
  setPluginEnabled(name: string, enabled: boolean): Promise<void>;
  uninstallPlugin(name: string): Promise<void>;
  authorizeMcp(server: string): Promise<void>;
  addDir(path: string): Promise<void>;
  runShell(command: string): Promise<void>;
  expectShellOutput(command: string, line: string): Promise<void>;
  setPlanMode(state: PlanModeState): Promise<void>;
  expectModes(modes: readonly SessionMode[]): Promise<void>;
  btw(question: string, reply: string): Promise<void>;
  btwDuringTurn(question: string, reply: string): Promise<void>;
  startGoal(objective: string, by?: GoalControl): Promise<void>;
  controlGoal(action: GoalAction, by?: GoalControl): Promise<void>;
  expectGoal(state: GoalState): Promise<void>;
  expectTodos(todos: readonly TodoItem[], control?: Control<readonly TodoItem[]>): Promise<void>;
  sendWhileInUse(text: string, holder: string): Promise<void>;
  retrySend(): Promise<void>;
  retryStillInUse(): Promise<void>;
  takeOver(answer?: TakeOverAnswer): Promise<void>;
  signIn(ending?: SignInEnding): Promise<void>;
  signOut(): Promise<void>;
  logOutOfProvider(name: string): Promise<void>;
  typeCommand(line: string, effects?: CommandEffects): Promise<void>;
  pressCtrlC(): Promise<void>;
  expectOnTerminal(text: string): Promise<void>;
  expectNotOnTerminal(text: string): Promise<void>;
  expectStartedProcess(text: string): Promise<void>;
  expectExitCode(code: number): Promise<void>;
}

export type Actions = { readonly [Name in Verb]: VerbSignatures[Name] };

export type ProductOn<S extends Surface> = { readonly [Name in Verb as [S] extends [SurfacesOf<Name>] ? Name : never]: VerbSignatures[Name] };

export const SECOND_TERMINAL_VERBS = [
  'send',
  'queue',
  'expectApproval',
  'approve',
  'reject',
  'stop',
  'expectStopped',
  'waitIdle',
  'expectTool',
  'expectReply',
  'expectTranscript',
  'exit',
  'newSession',
  'openSession',
  'sendWhileInUse',
  'retryStillInUse',
  'takeOver',
] as const satisfies readonly Verb[];

export type SecondTerminalVerb = (typeof SECOND_TERMINAL_VERBS)[number];

export type SecondTerminal = Pick<Actions, SecondTerminalVerb>;

export interface InstallPluginOptions {
  readonly grants?: readonly string[];
  readonly asksToAuthorize?: string;
}

export type Diagnostic = { readonly name: string; readonly body: string } | { readonly name: string; readonly path: string };

export class UnexpectedTranscriptText extends Error {
  readonly text: string;
  readonly count: number;

  constructor(text: string, count: number, details: string) {
    super(`expectTranscript() expected no occurrences of ${JSON.stringify(text)}, found ${count}.\n${details}`);
    this.text = text;
    this.count = count;
  }
}

export class StartupFailure extends Error {
  readonly diagnostics: readonly Diagnostic[];
  readonly recordings: readonly Recording[];

  constructor(cause: unknown, diagnostics: readonly Diagnostic[], message = cause instanceof Error ? cause.message : String(cause), recordings: readonly Recording[] = []) {
    super(message, { cause });
    this.diagnostics = diagnostics;
    this.recordings = recordings;
  }
}

export type Frame = { readonly kind: 'image'; readonly png: Buffer } | { readonly kind: 'text'; readonly text: string };

type SessionVerb = { [Name in Verb]: (typeof VERBS)[Name] extends { readonly bySession: true } ? Name : never }[Verb];

export interface SessionPick {
  readonly pick: string;
  readonly model?: string;
  readonly firstPrompt?: string;
}

export type Relaunch = 'printed-resume-command' | SessionPick;

export interface ReopenState {
  readonly sessionId?: string;
  readonly resumeCommand?: readonly string[];
  readonly size?: WindowSize;
  readonly models?: readonly string[];
}

export interface Reopen {
  readonly launch: number;
  readonly lastPrompt: string | undefined;
  readonly state: ReopenState;
  readonly relaunch?: Relaunch;
}

export interface SurfaceControls {
  idle(): Promise<boolean>;
  reopenState(): ReopenState;
  frame(): Promise<Frame>;
  close(): Promise<void>;
  quitDuringTurn(): Promise<void>;
  kill(): Promise<void>;
  processId(): number | undefined;
  networkViolations(): Promise<readonly string[]>;
  diagnostics(): Promise<readonly Diagnostic[]>;
  mark(label: string): Promise<void>;
  recordings(): Promise<readonly Recording[]>;
}

export type DriverActionsOn<S extends Surface> = Omit<ProductOn<S>, SessionVerb>;

export type SurfaceDriver<S extends Surface> = DriverActionsOn<S> & SurfaceControls;

export interface KimiSignIn {
  readonly userCode: string;
  readonly verificationUrl: string;
  readonly state: 'pending' | 'approved' | 'denied' | 'signed-in';
}

export interface KimiAccount {
  readonly baseUrl: string;
  readonly oauthHost: string;
  readonly modelName: string;
  readonly modelDisplayName: string;
  readonly nickname: string;
  readonly only: boolean;
  signIns(): readonly KimiSignIn[];
}

export interface SurfaceLaunch {
  readonly home: TestHome;
  readonly kimiAccount?: KimiAccount;
  readonly workspaceTrust?: 'trust' | 'exit';
  readonly args?: readonly string[];
  readonly reopen?: Reopen;
  readonly variant?: Variant;
  readonly mcpAuthorization?: true;
  readonly terminalLagMs?: number;
  readonly configuredModel?: string;
  readonly kimiCliMigration?: 'with-sessions';
  readonly secondTerminal?: true;
  readonly windowsConsole?: true;
  readonly windowsClipboard?: string;
}
