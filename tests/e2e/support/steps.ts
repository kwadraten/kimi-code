import { PERMISSION_MODE_NAMES, waitOutcome, wantedChanges, wantedOutput, type Actions, type ApprovalExpectation, type ComposerKey, type GoalAction, type GoalState, type SessionMode, type SwitchChoice, type SwitchOptions, type WaitOutcome, type TaskStatus, type TodoStatus, type ToolExpectation, type ToolStatus, type Verb } from './verbs';

const LONGEST_QUOTE = 60;

export const TOOL_STATUS_WORDS: Readonly<Record<ToolStatus, string>> = {
  done: '已完成',
  failed: '失败',
  rejected: '被拒绝',
  running: '运行中',
};

const WAIT_OUTCOME_WORDS: { readonly [O in WaitOutcome]: string } = { finished: '等到了一个任务结束', interrupted: '被新输入打断', 'timed out': '超时' };

const COMPOSER_KEY_WORDS: { readonly [K in ComposerKey]: string } = { left: '左键', right: '右键', up: '上键', down: '下键', backspace: '退格键' };

const GOAL_ACTION_STEPS: { readonly [A in GoalAction]: string } = { pause: '用户暂停目标', resume: '用户恢复目标', cancel: '用户取消目标并确认' };

const MODE_WORDS: { readonly [M in SessionMode]: string } = {
  auto: quote(PERMISSION_MODE_NAMES.auto),
  yolo: quote(PERMISSION_MODE_NAMES.yolo),
  plan: '计划模式',
  swarm: 'Swarm',
};

const GOAL_STATE_STEPS: { readonly [S in GoalState]: string } = {
  active: '检查目标在进行中',
  paused: '检查目标已暂停',
  blocked: '检查目标被卡住',
  none: '检查没有目标',
};

const TASK_STATUS_WORDS: { readonly [S in TaskStatus]: string } = { running: '正在跑', done: '已完成', failed: '失败了', stopped: '已停止' };

const TODO_STATUS_WORDS: { readonly [S in TodoStatus]: string } = { pending: '待办', in_progress: '进行中', done: '已完成' };

const SWITCH_CHOICES: Record<SwitchChoice, string> = { compact: '压缩后继续', continue: '直接继续', cancel: '取消' };

function answered(options: SwitchOptions | undefined): string {
  return options === undefined ? '' : `，在确认框里选${quote(SWITCH_CHOICES[options.asks.choose])}`;
}

export function quote(text: string): string {
  return `「${text.length > LONGEST_QUOTE ? `${text.slice(0, LONGEST_QUOTE)}…` : text}」`;
}

function approvalCheck(expectation: ApprovalExpectation): string {
  const { added, removed } = wantedChanges(expectation);
  const changes = [...added.map((line) => `新增${quote(line)}`), ...removed.map((line) => `删除${quote(line)}`)];
  const from = expectation.from === undefined ? '' : `，来自子 agent ${quote(expectation.from)}`;
  return `检查审批：${expectation.name}${quote(expectation.target)}${from}${changes.length === 0 ? '' : `，改动里${changes.join('、')}`}`;
}

function toolCheck(expectation: ToolExpectation): string {
  if (expectation.name === 'TaskOutput') {
    const outcome = waitOutcome(expectation);
    return `检查工具卡：TaskOutput ${outcome === undefined ? '正在等后台任务' : `等待结束，${WAIT_OUTCOME_WORDS[outcome]}`}`;
  }
  const output = wantedOutput(expectation);
  const printed = output === undefined ? '' : `，输出里有${quote(output)}`;
  return `检查工具卡：${expectation.name}${quote(expectation.target)}${TOOL_STATUS_WORDS[expectation.status]}${printed}`;
}

export const STEP_TITLES: { readonly [Name in Verb]: (...args: Parameters<Actions[Name]>) => string } = {
  typeCommand: (line) => `用户在命令行敲${quote(line)}`,
  pressCtrlC: () => '用户在命令行按 Ctrl+C',
  expectOnTerminal: (text) => `检查终端上有${quote(text)}`,
  expectNotOnTerminal: (text) => `检查终端上没有${quote(text)}`,
  expectStartedProcess: (text) => `检查命令启动的进程里有${quote(text)}，记下这些进程，命令结束后不能留下`,
  expectExitCode: (code) => `等命令结束，检查退出码是 ${code}`,
  send: (text) => `用户发送${quote(text)}`,
  expectWindowsConsoleRestored: () => '检查 Windows 控制台输入模式已恢复',
  pasteWindowsImage: (text) => `在 Windows 终端用 Alt+V 粘贴图片并发送${quote(text)}`,
  pasteImage: (path, text) => `用户从剪贴板粘贴图片${quote(path)}，发送${quote(text)}`,
  mention: (path, text) => `用户在输入框里用 @ 提到${quote(path)}，接着写${quote(text)}发送`,
  mentionBy: (typed, path, text) => `用户在输入框里只敲${quote(`@${typed}`)}，从菜单选中${quote(path)}，接着写${quote(text)}发送`,
  editQueued: (text, addition) => `用户按上键取回排队的${quote(text)}，补上${quote(addition)}重新排队`,
  discardDraft: (draft) => `用户敲了${quote(draft)}又按 Ctrl+C 清掉`,
  interrupt: () => '用户按 Ctrl+C 停止回合',
  openSessionList: () => '用户打开会话列表',
  leaveSessionList: () => '用户按 Esc 离开会话列表，检查对话画面和打开前一样',
  approveByClick: () => '用户用鼠标点「Approve once」批准',
  scrollBack: (text) => `用户往上滚滚轮，直到看见${quote(text)}`,
  scrollDown: (text) => `用户往下滚滚轮，直到看见${quote(text)}`,
  expectWindowTitle: (title) => `检查终端窗口的标题里有${quote(title)}`,
  lookAway: () => '用户切到别的窗口',
  lookBack: () => '用户切回终端窗口',
  expectNotifications: (count) => (count === 0 ? '检查用户换窗口之后终端没有响铃' : `检查用户换窗口之后终端响铃 ${count} 次`),
  queue: (text) => `用户趁回合还在进行，把${quote(text)}排进队列`,
  queueSkill: (name, args, entry, file) =>
    `用户趁回合还在进行，${entry === 'typed' ? '手打命令' : ''}把技能${quote(name)}${args === undefined ? '' : `和参数${quote(args)}`}${file === undefined ? '' : `、再从加号菜单加上文件${quote(file)}`}排进队列`,
  steer: (text) => `用户趁回合还在进行，插话${quote(text)}`,
  steerImage: (path, text) => `用户趁回合还在进行，粘贴图片${quote(path)}，插话${quote(text)}`,
  queueImage: (path, text) => `用户趁回合还在进行，粘贴图片${quote(path)}，让${quote(text)}排队`,
  steerQueued: () => '用户把排队的那条消息改成插进当前回合（Ctrl+S）',
  expectQueued: (text) => `检查${quote(text)}在排队区里，并且只有这一条，对话里没有它`,
  background: () => '用户把正在跑的命令转到后台',
  expectTask: ({ description, status, output }) => `检查后台任务：${quote(description)}${TASK_STATUS_WORDS[status]}${output === undefined ? '' : `，输出里有${quote(output)}`}`,
  setSwarmMode: (state) => `用户${state === 'on' ? '打开' : '关掉'} Swarm 模式`,
  stopTask: (description) => `用户在任务列表里停掉${quote(description)}`,
  approve: (options) => (options?.for === 'session' ? '用户批准，本会话内同样的操作不再询问' : '用户批准'),
  reject: () => '用户拒绝',
  rejectWithFeedback: (feedback) => `用户拒绝，并说明理由${quote(feedback)}`,
  expectApproval: approvalCheck,
  approvePlan: (approach) => (approach === undefined ? '用户批准计划' : `用户选方案${quote(approach)}，批准计划`),
  revisePlan: (feedback) => `用户要求修改计划，意见是${quote(feedback)}`,
  expectPlanReview: (text) => `检查待审阅的计划里有${quote(text)}`,
  answer: (option) => `用户回答问题，选${quote(option)}`,
  answerSeveral: (options) => `用户回答问题，选${options.map((option) => quote(option)).join('和')}`,
  answerEach: (options) => `用户依次回答一起问的几个问题，分别选${options.map((option) => quote(option)).join('、')}`,
  answerOther: (text) => `用户回答问题，自己填${quote(text)}`,
  dismissQuestion: () => '用户关掉问题，不回答',
  setPermissionMode: (mode) => `用户把权限模式切到${quote(PERMISSION_MODE_NAMES[mode])}`,
  usePermissionShortcut: (mode, decision) => `用户输入 /${mode}，检查预选的权限模式并${decision === 'confirm' ? '确认' : '取消'}`,
  stop: () => '用户停止回合',
  expectStopped: () => '检查最近一回合带着「已停止」的标记',
  waitIdle: () => '等回合结束',
  expectRetrying: (attempt) => `检查界面说正在第 ${attempt} 次请求模型`,
  expectContextUsage: (tokens) => `检查界面上的上下文用量就是模型报的 ${tokens} 个 token，占比也对得上`,
  expectTool: toolCheck,
  expectReply: (text) => `检查回复里有${quote(text)}`,
  expectError: (text) => `检查回合失败了，错误里有${quote(text)}`,
  expectAbsent: (text) => `检查回复里没有${quote(text)}`,
  restart: () => '用户关掉产品再打开，回到原来的会话',
  restartDuringTurn: () => '用户在回合进行中关掉产品，再打开，回到原来的会话',
  undo: (prompt) => (prompt === undefined ? '用户撤销最近一条消息' : `用户撤销到${quote(prompt)}这条消息`),
  recallPrevious: () => '用户在输入框里按上键，调回上一条提示',
  recallNext: () => '用户在输入框里按下键，调回较新的提示',
  submit: (text) => `用户把输入框里的${quote(text)}发出去`,
  expectComposer: (text) => (text === '' ? '检查输入框是空的' : `检查输入框里是${quote(text)}`),
  typeInComposer: (text) => `用户在输入框的光标处打字${quote(text)}`,
  pressInComposer: (key, times = 1) => `用户在输入框里按 ${times} 次${COMPOSER_KEY_WORDS[key]}`,
  pasteBlock: (text) => `用户在输入框里粘贴 ${text.split('\n').length} 行文字，看到它折叠成占位`,
  selectInComposer: (text) => `用户用鼠标在输入框里拖选${quote(text)}`,
  expectCaret: ({ before, after, outOfView }) =>
    `检查终端光标在输入框里，左边是${quote(before)}，右边是${quote(after)}${outOfView === undefined ? '' : `，${quote(outOfView)}滚出了输入框`}`,
  relaunch: (how) =>
    how === 'printed-resume-command'
      ? '用户退出 TUI，照着退出时打印的「To resume this session」命令重新打开'
      : `用户退出 TUI，用 kimi -S${how.model === undefined ? '' : ` -m ${how.model}`} 打开会话选择器，选${quote(how.pick)}`,
  newSession: () => '用户新建一个会话',
  renameSession: (title) => `用户用 /title 将会话改名为${quote(title)}，再查询当前标题`,
  newWorktreeSession: () => '用户新建一个 worktree，并在里面开启新会话',
  switchWorktree: (name) => `用户从 /worktree 切换到检出目录${quote(name)}`,
  deleteWorktree: (choice, files) => `用户核对删除 worktree 会丢失 ${files} 个未提交文件，${choice === 'keep' ? '取消并保留' : '只删除 worktree，保留分支'}`,
  fork: () => '用户分叉当前会话，进入分叉出来的会话',
  deleteSession: (title) => `用户删除会话${quote(title)}`,
  sendPasted: (pasted, question) => `用户把 ${pasted.split('\n').length} 行文字粘贴进输入框，接着打${quote(question)}，按 Enter 发送`,
  expectSessions: (titles) => `检查会话列表：${titles.map((title) => quote(title)).join('、')}`,
  startCompaction: () => '用户手动压缩上下文（/compact），压缩还在进行',
  compactDuringTurn: (instruction) => `用户在回合进行中输入 /compact${instruction === undefined ? '' : `，附加要求${quote(instruction)}`}，产品显示本轮结束后压缩`,
  compact: (instruction) => (instruction === undefined ? '用户手动压缩上下文（/compact）' : `用户手动压缩上下文，附加要求${quote(instruction)}`),
  resize: (size) => (size === 'narrow' ? '用户把窗口拉窄' : size === 'tall' ? '用户把窗口拉高' : size === 'small' ? '用户把窗口缩到小屏幕那么大' : '用户把窗口拉回原来的大小'),
  expectTranscript: (text, expectedCount) => expectedCount === 0 ? `检查整段对话里没有${quote(text)}` : `检查整段对话里有${quote(text)}`,
  expectNotice: (text) => `检查有一条提示写着${quote(text)}`,
  exit: () => '用户退出，回到原来的 shell',
  expectTerminalRestored: () => '检查终端回到了正常的输入模式',
  openSession: (title) => `用户回到之前标题为${quote(title)}的会话`,
  openBrokenSession: (title, problem) => `用户点开这个版本读不了的会话${quote(title)}，产品告诉用户${quote(problem)}`,
  searchSession: (query, title, open) => `用户搜索${quote(query)}，${open === 'keyboard' ? '用键盘' : ''}打开标题为${quote(title)}的会话`,
  reload: () => '用户重新加载会话（/reload）',
  init: () => '用户用 /init 生成 AGENTS.md',
  useSkill: (name, args) => (args === undefined ? `用户使用技能${quote(name)}` : `用户使用技能${quote(name)}，参数${quote(args)}`),
  switchModelForSession: (name) => `用户只在本会话里把模型换成${quote(name)}`,
  switchModel: (name, options) => `用户把模型换成${quote(name)}${answered(options)}`,
  switchModelDuringTurn: (name) => `用户在回合进行中把模型换成${quote(name)}`,
  setSubagentModel: (name) => `用户在设置里把子 agent 的模型换成${quote(name)}`,
  setThinkingEffort: (effort, options) => `用户把思考强度调成${quote(effort)}${answered(options)}`,
  installPlugin: (name, options) => `用户从插件市场安装插件${quote(name)}，被问到是否信任第三方来源时选信任${options?.grants === undefined ? '' : `，核对它要的 ${options.grants.length} 项权限后同意`}${options?.asksToAuthorize === undefined ? '' : `，浏览器随后打开${quote(options.asksToAuthorize)}的授权页`}`,
  setPluginEnabled: (name, enabled) => (enabled ? `用户在已安装的插件里重新打开${quote(name)}` : `用户在已安装的插件里关掉${quote(name)}`),
  uninstallPlugin: (name) => `用户卸载插件${quote(name)}，并在确认框里确认`,
  authorizeMcp: (server) => `产品请用户授权 MCP 服务${quote(server)}，用户在浏览器打开的授权页里点 Approve，产品连上了它`,
  addDir: (path) => `用户用 /add-dir 把${quote(path)}加进本会话的工作区`,
  setPlanMode: (state) => (state === 'on' ? '用户打开计划模式' : '用户关掉计划模式'),
  expectModes: (modes) => (modes.length === 0 ? '检查底栏没有显示任何模式' : `检查底栏显示的模式依次是${modes.map((mode) => MODE_WORDS[mode]).join('、')}`),
  btw: (question, reply) => `用户用 /btw 问旁路问题${quote(question)}，看到旁路回答${quote(reply)}后回到主对话`,
  btwDuringTurn: (question, reply) => `用户在回合进行中用 /btw 问旁路问题${quote(question)}，看到旁路回答${quote(reply)}后回到主对话`,
  startGoal: (objective, by) => `用户${by === 'command' ? '在输入框里用 /goal ' : ''}开始一个目标${quote(objective)}`,
  controlGoal: (action, by) => `${GOAL_ACTION_STEPS[action]}${by === 'command' ? `，用输入框里的 /goal ${action}` : ''}`,
  expectGoal: (state) => GOAL_STATE_STEPS[state],
  runShell: (command) => `用户在输入框里按 ! 进入 shell 模式，运行${quote(command)}`,
  expectShellOutput: (command, line) => `检查对话里${quote(command)}的输出有一行${quote(line)}`,
  expectTodos: (todos) => (todos.length === 0 ? '检查没有待办清单' : `检查待办清单依次是${todos.map(({ title, status }) => `${quote(title)}（${TODO_STATUS_WORDS[status]}）`).join('、')}`),
  sendWhileInUse: (text, holder) => `用户发送${quote(text)}，产品说这个会话正被另一个 ${holder} 使用，没有发出去`,
  retrySend: () => '用户在「Session in use」提示里选 Retry，消息发了出去',
  retryStillInUse: () => '用户在「Session in use」提示里选 Retry，产品说会话仍被占用，给出「Take over」',
  takeOver: (answer) => {
    if (answer === undefined) return '用户点「Take over」，对方交出会话，消息发了出去';
    if ('refusedBecause' in answer) return `用户点「Take over」，对方没有交出会话，产品说明原因${quote(answer.refusedBecause)}，消息回到输入框`;
    if ('stopsTasks' in answer) return `用户点「Take over」，产品列出对方的后台任务${answer.stopsTasks.map(quote).join('、')}，用户确认停掉它们再接管，消息发了出去`;
    return `用户点「Take over」，产品列出对方的后台任务${answer.keepsTasks.map(quote).join('、')}，用户取消，消息回到输入框`;
  },
  signIn: () => '用户登录 Kimi 账号，在产品打开的授权页里同意',
  signOut: () => '用户退出 Kimi 账号',
  logOutOfProvider: (name) => `用户用 /logout 移除服务商${quote(name)}`,
};

export const DISK_TITLES = {
  worktrees: () => '用户在终端里列出工作区的其他 worktree',
  worktreeRead: (path: string, file: string): string => `用户在磁盘上读取 worktree ${quote(path)}里的${quote(file)}`,
  write: (path: string, content: string): string => `用户在磁盘上把${quote(path)}写成${quote(content.replaceAll('\n', String.raw`\n`))}`,
  file: (path: string, content: string): string => `检查磁盘：${quote(path)}的内容是${quote(content.replaceAll('\n', String.raw`\n`))}`,
  missing: (path: string): string => `检查磁盘：${quote(path)}不存在`,
  exited: (path: string): string => `检查进程：命令记在${quote(path)}里的进程已经退出`,
};

export const CLOCK_TITLE = (time: string): string => `本机的时间变成${quote(time)}`;

export const CONFIG_TITLE = '用户编辑配置文件';

export const IDLE_SESSIONS_RELEASED_TITLE = '等几秒，直到没有客户端还占着空闲的会话';

export const SESSION_IN_USE_TITLE = '等到有客户端占着会话';

export const SECOND_TERMINAL_TITLE = '用户另开一个终端，在同一个工作区里运行 kimi';

export const SECOND_TERMINAL_PREFIX = '另一个终端里：';

export const GIT_TITLE = (args: readonly string[]): string => `用户在终端里运行${quote(['git', ...args].join(' '))}`;

export const MCP_TITLES = {
  addTool: (server: string, tool: string): string => `MCP 服务${quote(server)}新增工具${quote(tool)}，等产品重新读取工具清单`,
  updateTool: (server: string, tool: string): string => `MCP 服务${quote(server)}修改工具${quote(tool)}，等产品重新读取工具清单`,
  removeTool: (server: string, tool: string): string => `MCP 服务${quote(server)}删除工具${quote(tool)}，等产品重新读取工具清单`,
  disconnect: (server: string): string => `MCP 服务${quote(server)}断开所有连接，等产品重新连上并读取工具清单`,
};
