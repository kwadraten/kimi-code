import { held, say } from '@moonshot-ai/testkit/model';

import { expect, scenario } from '../../support/scenario';

scenario(
  'steers and queues in a published-version session, then reopens it again after stopping the queued reply',
  {
    releasedSession: '2.9.1',
  },
  async ({ product, model, releasedSession }) => {
    const draft = 'Draft a release checklist.';
    const steer = 'Make the checklist about migration.';
    const queued = 'Also draft a short announcement.';
    const corrected = 'Migration checklist: back up the workspace.';
    const partial = 'The announcement starts here.';
    const cancelled = 'This sentence should never be delivered.';
    const followUp = 'What should I do first?';
    const final = 'Back up the workspace first.';
    model.script(
      held('draft', say('Preparing the checklist.'), 0),
      held('migration', say(corrected), 0),
      held('announcement', say([partial, cancelled]), 1),
      say(final),
    );

    await product.newSession();
    await product.openSession(releasedSession.title);
    await product.expectTranscript(releasedSession.lastAnswer);
    expect(model.requests('main'), '重开发布版会话不会自动请求模型').toHaveLength(0);
    await product.send(draft);
    const first = await model.hold('draft').reached();
    expect(first.texts('assistant'), '第一个新回合仍带发布版的回答').toContain(releasedSession.lastAnswer);

    await product.steer(steer);
    const migration = await model.hold('migration').reached();
    expect(migration.userTextsSinceReply, '插话和原始任务一起交给当前回合').toEqual([draft, steer]);
    await product.queue(queued);
    expect(model.requests('main'), '当前回合结束以前排队消息没有被发送').toHaveLength(2);
    model.hold('migration').release();
    const announcement = await model.hold('announcement').reached();
    expect(announcement.userTextsSinceReply, '排队消息在当前回合后单独发送一次').toEqual([queued]);
    await product.expectReply(partial);
    await product.stop();
    await product.waitIdle();
    model.hold('announcement').release();
    expect(model.requests('main').map(request => request.state), '插话取消原请求，停止取消排队回合的请求').toEqual(['aborted', 'finished', 'aborted']);

    await product.restart();
    for (const text of [releasedSession.lastAnswer, corrected, partial]) await product.expectTranscript(text);
    await product.expectStopped();
    await product.expectAbsent(cancelled);
    await product.send(followUp);
    await product.waitIdle();
    await product.expectReply(final);
    const requests = model.requests('main');
    expect(requests, '重启后仅为追问额外请求一次模型').toHaveLength(4);
    expect(requests[3]?.texts('assistant'), '停止并重开后追问仍带真实发布版的回答').toContain(releasedSession.lastAnswer);
    expect(requests[3]?.userTextsSinceReply, '追问独立发送，无排队消息重放').toEqual([followUp]);
  },
);
