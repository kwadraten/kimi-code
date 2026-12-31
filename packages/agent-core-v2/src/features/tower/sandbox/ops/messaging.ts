import type {
  ToolExecuteContext,
  ToolPrepareContext,
  ToolPreparation,
  ToolReturn,
} from '@moonshot-ai/core/tool/types';
import type { PromptOrigin } from '#/agent/contextMemory/types';
import { IAgentLoopService } from '#/agent/loop/loop';
import { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { agentTaskInfo } from '#/features/task/agent/handler';
import {
  type AgentCoreTool,
  type AgentToolContext,
  type AgentToolFields,
  IAgentToolExecutorService,
} from '#/agent/toolExecutor/toolExecutor';
import {
  failedToolReturn,
  textToolReturn,
  type AgentToolPrepared,
} from '#/agent/toolExecutor/toolPrepared';
import { ISessionEventBus } from '#/app/event/eventBus';
import { BROADCAST_NAME, TOWER_NAME, TowerProtocolError } from '#/features/tower/protocol/index';
import type { TowerSendResult, TowerState, TowerStore } from '#/features/tower/protocol/index';
import { branchTip, branchExists } from '#/features/tower/protocol/git';
import {
  isRtsSubject,
  parseRtsEvent,
  renderRtsBody,
  senderProblem,
} from '#/features/tower/rts/events';
import { completionProblems, recordEvent, routeEvent } from '#/features/tower/rts/intake';
import { REVIEW_DISCIPLINE_TAGS } from '#/features/tower/rts/prompts/index';
import { missionRunRole, recordRunUsage, RtsRegistry } from '#/features/tower/rts/registry';
import { rosterRole } from '#/features/tower/rts/roles';
import { TowerInboxSent } from '#/features/tower/towerOps';
import { IAgentLifecycleService } from '#/session/agentLifecycle/agentLifecycle';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { toInputJsonSchema } from '#/tool/input-schema';

import {
  TowerCompleteInputSchema,
  TowerReviewInputSchema,
  TowerSendInputSchema,
  type TowerCompleteInput,
  type TowerReviewInput,
  type TowerSendInput,
} from '../schemas';
import { liveRunUsage, runTowerCallerTool, runTowerMessagingTool, runningTowerAgentIds, towerOpPreparation } from './support';

function notificationToolReturn(output: string, ...errors: (string | undefined)[]): ToolReturn {
  return errors.some((error) => error !== undefined) ? failedToolReturn(output) : textToolReturn(output);
}

const STEER_SUBJECT_PREVIEW_MAX = 120;

export interface TowerDeliveryServices {
  readonly sessionBus: ISessionEventBus | undefined;
  readonly toolExecutor: IAgentToolExecutorService | undefined;
  readonly agentLifecycle: IAgentLifecycleService;
  readonly state: TowerState;
}

export function deliverTowerMessage(
  services: TowerDeliveryServices,
  sent: TowerSendResult,
): string {
  const { item } = sent;
  if (
    services.sessionBus !== undefined &&
    item.from !== TOWER_NAME &&
    (item.to === TOWER_NAME || item.to === BROADCAST_NAME)
  ) {
    services.sessionBus.publish(
      new TowerInboxSent({
        from: item.from,
        to: item.to,
        subject: item.subject,
        messageId: item.messageId,
        file: item.file,
        sentAt: item.sentAt,
        missionId: sent.missionId,
      }),
    );
  }
  const entry =
    item.to === TOWER_NAME || item.to === BROADCAST_NAME
      ? undefined
      : services.state.roster.agents.find((agent) => agent.name === item.to);
  const undelivered =
    item.from === TOWER_NAME &&
    entry !== undefined &&
    services.toolExecutor !== undefined &&
    !runningTowerAgentIds(services.toolExecutor).has(entry.agentId);
  const note = undelivered
    ? `\nnote: ${item.to} has no running task in this session — the message sits in its inbox until you deliver it with Agent(resume="${entry.agentId}", run_in_background=true, prompt="...")`
    : '';
  return `${steerIntoRunningAgent(services, sent)}${note}`;
}

function steerIntoRunningAgent(
  services: TowerDeliveryServices,
  sent: TowerSendResult,
): string {
  const { item } = sent;
  if (item.to === TOWER_NAME || item.to === BROADCAST_NAME) return '';
  const entry = services.state.roster.agents.find((agent) => agent.name === item.to);
  if (entry === undefined) return '';
  try {
    const handle = services.agentLifecycle.handleOf(entry.agentId);
    if (handle === undefined) return '';
    const loop = handle.accessor.get(IAgentLoopService);
    if (loop.snapshot().state !== 'running') return '';
    const subject =
      item.subject.length > STEER_SUBJECT_PREVIEW_MAX
        ? `${item.subject.slice(0, STEER_SUBJECT_PREVIEW_MAX)}…`
        : item.subject;
    loop.notify({
      message: {
        role: 'user',
        content: [
          {
            type: 'text',
            text: `[tower inbox] new message from ${item.from}: "${subject}" — read it now with tower.inbox.list() (via TowerExec) and act on it before continuing.`,
          },
        ],
        origin: { kind: 'injection', variant: 'tower_inbox_steer' } as PromptOrigin,
      },
    });
    return `\nnote: ${item.to} is mid-turn — the message was steered into its running turn; it sees the directive at its next step boundary.`;
  } catch {
    return '';
  }
}

export class TowerSendOp implements AgentCoreTool<TowerSendInput> {
  readonly name = 'TowerSend' as const;
  readonly description = 'Send a tower inbox message';
  readonly parameters: Record<string, unknown> = toInputJsonSchema(TowerSendInputSchema);

  constructor(
    @ISessionContext private readonly sessionContext: ISessionContext,
    @IAgentScopeContext private readonly scopeContext: IAgentScopeContext,
    @ISessionEventBus private readonly sessionBus: ISessionEventBus,
    @IAgentToolExecutorService private readonly tasks: IAgentToolExecutorService,
    @IAgentLifecycleService private readonly agentLifecycle: IAgentLifecycleService,
  ) {}

  prepare({ args }: ToolPrepareContext<TowerSendInput>): ToolPreparation<AgentToolPrepared> {
    return towerOpPreparation(this.name, `Sending tower message to ${args.to}: ${args.subject}`);
  }

  execute(
    ctx: ToolExecuteContext<TowerSendInput, AgentToolContext, AgentToolFields, AgentToolPrepared>,
  ): Promise<ToolReturn> {
    const { args } = ctx;
    return runTowerMessagingTool(this.sessionContext, this.scopeContext.agentId, async ({ store, resolved }) => {
      const caller = resolved.caller;
      const to = args.to.trim();
      if (isRtsSubject(args.subject)) {
        return this.sendRtsEvent(args, store, resolved.state, caller, to);
      }
      const sent = await store.sendDetailed(caller, {
        to,
        subject: args.subject,
        body: args.body,
        scope: args.scope,
        action: args.action,
        consentRef: args.consent_ref,
      });
      const delivery = deliverTowerMessage(
        {
          sessionBus: this.sessionBus,
          toolExecutor: this.tasks,
          agentLifecycle: this.agentLifecycle,
          state: resolved.state,
        },
        sent,
      );
      const lines = [`message sent to ${args.to}\nfile: ${sent.item.file}${delivery}`];
      if (resolved.placeholder === true) {
        lines.push(
          `note: the tower state was recovered after a loss, so your roster entry was reconstructed as placeholder "${caller}" — your original name and mission assignment are gone; the recovered state's recoveredAt marker reminds the tower to report the history loss to the user`,
        );
      }
      if (sent.activityLogError !== undefined) {
        lines.push(`activity log error: ${sent.activityLogError}`);
      }
      return notificationToolReturn(lines.join('\n'), sent.activityLogError);
    });
  }

  private async sendRtsEvent(
    args: TowerSendInput,
    store: TowerStore,
    state: TowerState,
    caller: string,
    to: string,
  ): Promise<ToolReturn> {
    const parsed = parseRtsEvent(args.subject, args.body);
    if (!parsed.ok) throw new TowerProtocolError(`${parsed.reason} — nothing was sent or registered`);
    const { event } = parsed;
    const entry = caller === TOWER_NAME ? undefined : store.findAgent(state, caller);
    const problem = senderProblem(
      event,
      caller === TOWER_NAME ? { kind: 'tower' } : { kind: 'agent', role: rosterRole(entry) },
    );
    if (problem !== undefined) throw new TowerProtocolError(problem);
    if (to !== TOWER_NAME && to !== BROADCAST_NAME && store.findAgent(state, to) === undefined) {
      throw new TowerProtocolError(`unknown recipient "${to}" — nothing was sent or registered`);
    }
    if (to === caller) throw new TowerProtocolError('cannot send an inbox message to yourself');

    const registry = new RtsRegistry(store);
    const { intake, recipients } = await registry.update((draft) => {
      const recorded = recordEvent(draft, event, {
        from: caller,
        role: rosterRole(entry),
        tower: state.createdAt,
        missionId: entry?.missionId ?? entry?.reviewMissionId,
        now: new Date(),
      });
      return {
        intake: { ...recorded, delivered: { ...recorded.delivered } },
        recipients: routeEvent(event, { to, from: caller, state, registry: draft }),
      };
    });
    const lines = [
      intake.duplicate
        ? `${event.type} ${event.eventId} was already registered; no second record was made`
        : `${event.type} ${event.eventId} registered`,
    ];
    if (intake.submitted !== undefined) {
      const { jobId, outcome, evidenceHash } = intake.submitted;
      lines.push(
        `evaluation job: ${jobId} (${outcome})${evidenceHash === undefined ? '' : ` — evidence ${evidenceHash} already exists; read it with tower.rts.get({ kind: "evidence", id: "${evidenceHash}" })`}`,
      );
    }
    const errors: string[] = [];
    for (const recipient of recipients) {
      if (intake.delivered[recipient] !== undefined) {
        lines.push(`already delivered to ${recipient}`);
        continue;
      }
      const sent = await store.sendDetailed(caller, {
        to: recipient,
        subject: event.type,
        body: renderRtsBody(event),
        scope: args.scope,
        action: args.action,
        consentRef: args.consent_ref,
      });
      await registry.update((draft) => {
        draft.events[event.eventId]!.delivered[recipient] = sent.item.messageId;
      });
      const delivery = deliverTowerMessage(
        {
          sessionBus: this.sessionBus,
          toolExecutor: this.tasks,
          agentLifecycle: this.agentLifecycle,
          state,
        },
        sent,
      );
      lines.push(`message sent to ${recipient}\nfile: ${sent.item.file}${delivery}`);
      if (sent.activityLogError !== undefined) errors.push(`activity log error: ${sent.activityLogError}`);
    }
    return notificationToolReturn([...lines, ...errors].join('\n'), errors[0]);
  }
}

export class TowerReviewOp implements AgentCoreTool<TowerReviewInput> {
  readonly name = 'TowerReview' as const;
  readonly description = 'Submit a tower branch review or artifact acceptance';
  readonly parameters: Record<string, unknown> = toInputJsonSchema(TowerReviewInputSchema);

  constructor(
    @ISessionContext private readonly sessionContext: ISessionContext,
    @IAgentScopeContext private readonly scopeContext: IAgentScopeContext,
    @ISessionEventBus private readonly sessionBus: ISessionEventBus,
    @IAgentToolExecutorService private readonly tasks: IAgentToolExecutorService,
    @IAgentLifecycleService private readonly agentLifecycle: IAgentLifecycleService,
  ) {}

  prepare({ args }: ToolPrepareContext<TowerReviewInput>): ToolPreparation<AgentToolPrepared> {
    return towerOpPreparation(this.name, `Submitting tower review for ${args.target}: ${args.status}`);
  }

  execute(
    ctx: ToolExecuteContext<TowerReviewInput, AgentToolContext, AgentToolFields, AgentToolPrepared>,
  ): Promise<ToolReturn> {
    const { args } = ctx;
    return runTowerCallerTool(this.sessionContext, this.scopeContext.agentId, async ({ store, state, caller }) => {
      if (caller !== TOWER_NAME && args.status === 'clean') {
        const pending = this.tasks.handlers().flatMap((handler) => {
          const snapshot = handler.snapshot();
          if (snapshot.status !== 'running' && snapshot.status !== 'stopping') return [];
          if (snapshot.fields.task === undefined) return [];
          const info = agentTaskInfo(handler);
          if (info.kind !== 'process' && info.kind !== 'agent') return [];
          const detail = (info.kind === 'process' ? info.command : info.description)
            .replaceAll(/\s+/g, ' ')
            .slice(0, 120);
          return [`${info.taskId}: ${detail}`];
        });
        if (pending.length > 0) {
          throw new TowerProtocolError(
            `cannot submit a clean review for "${args.target}" while ${String(pending.length)} background task(s) are still running (${pending.join('; ')}) — wait for verification tasks to finish (TaskOutput with a positive timeout) and confirm their exit codes, or stop tasks you no longer need (TaskStop), then retry tower.review`,
          );
        }
      }
      const reviewer = caller === TOWER_NAME ? undefined : store.findAgent(state, caller);
      if (args.status === 'clean' && rosterRole(reviewer) === 'reviewer') {
        const missing = REVIEW_DISCIPLINE_TAGS.filter(
          (tag) => !(args.checks ?? []).some((check) => check.startsWith(tag) && check.length > tag.length + 1),
        );
        if (missing.length > 0) {
          throw new TowerProtocolError(
            `cannot submit a clean review for "${args.target}": this branch is RTS research, so checks must include an entry starting with ${missing.join(', ')} that says what you verified or why it does not apply`,
          );
        }
        await assertRtsReviewEvidence(store, state, args.target, args.reviewed_tip ?? reviewer?.reviewTargetTip);
      }
      const artifactMission = state.missions.find(
        (mission) =>
          mission.branch === args.target &&
          mission.kind === 'artifact' &&
          mission.status !== 'merged' &&
          mission.status !== 'abandoned',
      );
      const result = await store.submitReview(caller, {
        target: args.target,
        reviewedTip: args.reviewed_tip,
        status: args.status,
        merge: args.merge,
        findings: args.findings,
        checks: args.checks,
        decision: args.decision,
        acceptanceTip: args.acceptance_tip,
      });
      const delivery = result.storedMessages
        .map((message) =>
          deliverTowerMessage(
            {
              sessionBus: this.sessionBus,
              toolExecutor: this.tasks,
              agentLifecycle: this.agentLifecycle,
              state,
            },
            message,
          ),
        )
        .join('');
      const notified = result.storedMessages.map((message) => message.item.to);
      const lines = [
        `review submitted: ${result.review.file}`,
        `notified: ${notified.length > 0 ? notified.join(', ') : '(none)'}`,
      ];
      if (result.notificationError !== undefined) {
        lines.push(`notification error: ${result.notificationError}`);
      }
      if (result.activityLogError !== undefined) {
        lines.push(`activity log error: ${result.activityLogError}`);
      }
      if (artifactMission !== undefined) {
        if (
          args.status === 'clean' &&
          args.merge === 'merge' &&
          caller === 'tower' &&
          result.review.mission === artifactMission.id
        ) {
          lines.push(
            `next: artifact acceptance for ${args.target} is recorded on the exact tip — the tower can tower.merge it in Dependency Flow order.`,
          );
        } else if (args.status === 'clean' && args.merge === 'merge') {
          lines.push(
            `next: ${args.target} is still waiting for mission-matching artifact acceptance recorded by reviewer=tower; this review alone does not make the artifact merge-ready.`,
          );
        } else if (args.status === 'clean') {
          lines.push(
            `next: ${args.target} is not merge-approved — artifact acceptance requires status "clean" with merge verdict "merge", recorded by reviewer=tower after presenting the key artifacts.`,
          );
        } else {
          lines.push(
            `next: ${args.target} is not merge-ready — the author must rework the artifacts, then the tower must record fresh artifact acceptance on the exact tip.`,
          );
        }
      } else if (args.status === 'clean' && args.merge === 'merge') {
        lines.push(
          `next: ${args.target} is merge-ready — the tower can tower.merge it in Dependency Flow order.`,
        );
      } else if (args.status === 'clean') {
        lines.push(
          args.merge === 'hold'
            ? `next: ${args.target} is blocked by the latest review's "hold" verdict — the merge gate rejects it; do not tower.merge until a later clean review with merge verdict "merge" supersedes it.`
            : `next: ${args.target} is not merge-approved — "fix-then-merge" is not approval; the merge gate requires a clean review with merge verdict "merge" before tower.merge.`,
        );
      } else {
        lines.push(
          `next: ${args.target} is not merge-ready — the gate requires a clean review with merge verdict "merge" on the exact tip; the author must fix and re-review.`,
        );
      }
      if (delivery.length > 0) lines.push(delivery);
      return notificationToolReturn(lines.join('\n'), result.notificationError, result.activityLogError);
    });
  }
}

async function assertRtsReviewEvidence(
  store: TowerStore,
  state: TowerState,
  target: string,
  reviewedTip: string | undefined,
): Promise<void> {
  const mission = state.missions.findLast((candidate) => candidate.branch === target);
  if (mission === undefined) return;
  const registry = await new RtsRegistry(store).load();
  const role =
    rosterRole(state.roster.agents.findLast((agent) => agent.kind === 'worker' && agent.missionId === mission.id)) ??
    missionRunRole(registry, state, mission.id);
  if (role === undefined) return;
  const problems = completionProblems({ role, mission, state, registry, branchTip: reviewedTip });
  if (problems.length === 0) return;
  throw new TowerProtocolError(
    `cannot submit a clean review for "${target}": the registered evidence does not cover this tip: ${problems.join('; ')}. Submit findings instead, or wait until the worker registers it`,
  );
}

async function assertRtsCompletion(store: TowerStore, state: TowerState, caller: string): Promise<void> {
  const entry = store.findAgent(state, caller);
  const role = rosterRole(entry);
  const mission = state.missions.find((candidate) => candidate.id === entry?.missionId);
  if (role === undefined || mission === undefined) return;
  const problems = completionProblems({
    role,
    mission,
    state,
    registry: await new RtsRegistry(store).load(),
    branchTip: (await branchExists(store.repoRoot, mission.branch))
      ? await branchTip(store.repoRoot, mission.branch)
      : undefined,
  });
  if (problems.length === 0) return;
  throw new TowerProtocolError(
    `mission ${mission.id} cannot complete as ${role} research yet: ${problems.join('; ')}. Register what is missing with tower.send, or record a mission blocker with tower.mission if you cannot`,
  );
}

export class TowerCompleteOp implements AgentCoreTool<TowerCompleteInput> {
  readonly name = 'TowerComplete' as const;
  readonly description = 'Complete a tower mission and store its notification';
  readonly parameters: Record<string, unknown> = toInputJsonSchema(TowerCompleteInputSchema);

  constructor(
    @ISessionContext private readonly sessionContext: ISessionContext,
    @IAgentScopeContext private readonly scopeContext: IAgentScopeContext,
    @ISessionEventBus private readonly sessionBus: ISessionEventBus,
    @IAgentToolExecutorService private readonly tasks: IAgentToolExecutorService,
    @IAgentLifecycleService private readonly agentLifecycle: IAgentLifecycleService,
  ) {}

  prepare(_context: ToolPrepareContext<TowerCompleteInput>): ToolPreparation<AgentToolPrepared> {
    return towerOpPreparation(this.name, 'Completing tower mission and storing its notification');
  }

  private async recordUsage(store: TowerStore): Promise<void> {
    const run = { sessionId: this.sessionContext.sessionId, agentId: this.scopeContext.agentId };
    const registry = new RtsRegistry(store);
    const { runs } = await registry.load();
    if (!runs.some((item) => item.sessionId === run.sessionId && item.agentId === run.agentId)) return;
    const usage = liveRunUsage(this.agentLifecycle, this.sessionContext, run);
    await registry.update((draft) => {
      recordRunUsage(draft, run, usage);
    });
  }

  execute(
    ctx: ToolExecuteContext<TowerCompleteInput, AgentToolContext, AgentToolFields, AgentToolPrepared>,
  ): Promise<ToolReturn> {
    const { args } = ctx;
    return runTowerMessagingTool(this.sessionContext, this.scopeContext.agentId, async ({ store, resolved }) => {
      await assertRtsCompletion(store, resolved.state, resolved.caller);
      const result = await store.complete(
        resolved.caller,
        args.report.trim(),
        args.key_artifacts,
      );
      await this.recordUsage(store);
      const delivery =
        result.message !== undefined
          ? deliverTowerMessage(
              {
                sessionBus: this.sessionBus,
                toolExecutor: this.tasks,
                agentLifecycle: this.agentLifecycle,
                state: resolved.state,
              },
              result.message,
            )
          : '';
      const lines: string[] = [];
      if (result.mission === undefined) {
        lines.push(
          `the tower state was recovered at ${result.recoveredAt ?? 'an unknown time'} after a loss — your mission record is gone, so no mission was marked completed and nothing pretends otherwise`,
        );
        if (result.message !== undefined) {
          lines.push(
            `your report was still delivered to the tower as a ${result.message.item.subject} message: ${result.message.item.file}`,
            result.notificationCreated
              ? 'notification: stored once'
              : 'notification: reused the stored message; no duplicate was written',
          );
        }
      } else {
        lines.push(`mission ${result.mission.id} persisted as ${result.mission.status}`);
        if (result.message !== undefined) {
          lines.push(
            `${result.message.item.subject} notification: ${result.message.item.file}`,
            result.notificationCreated
              ? 'notification: stored once'
              : 'notification: reused the stored message; no duplicate was written',
          );
        }
      }
      if (result.notificationError !== undefined) {
        lines.push(`notification error: ${result.notificationError}`);
      }
      if (result.activityLogError !== undefined) {
        lines.push(`activity log error: ${result.activityLogError}`);
      }
      if (delivery.length > 0) lines.push(delivery);
      return notificationToolReturn(lines.join('\n'), result.notificationError, result.activityLogError);
    });
  }
}
