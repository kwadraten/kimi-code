import { held, say } from '@moonshot-ai/testkit/model';

import { expect, scenario } from '../../support/scenario';

scenario(
  'replaces a reply cut off mid-stream with the retried one',
  {},
  async ({ product, model }) => {
    const draft = 'Draft answer that gets cut';
    model.script(held('mid', say(['Draft answer ', 'that gets cut', ' x']), 2), say('Final answer after the retry.'));

    await product.send('Summarise the project status.');
    await model.hold('mid').reached();
    await product.expectReply(draft);
    model.hold('mid').cut();
    await product.waitIdle();

    expect(model.requests('main').map((request) => request.state), '回复截断后重试一次并成功完成').toEqual(['cut', 'finished']);
    await product.expectReply('Final answer after the retry.');
    await product.expectAbsent(draft);
  },
);
