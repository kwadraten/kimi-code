import { httpError } from '@moonshot-ai/testkit/model';

import { expect, scenario } from '../../support/scenario';

scenario(
  'still shows a failed turn as failed after the user restarts the product',
  {},
  async ({ product, model }) => {
    const prompt = 'Summarise the deployment status.';
    const refusal = 'The example service refused this request.';
    model.script(httpError(400, { message: refusal }));

    await product.send(prompt);
    await product.waitIdle();
    await product.expectError(refusal);

    await product.restart();
    await product.expectTranscript(prompt);
    await product.expectError(refusal);
    expect(model.requests('main'), '重启后保留失败状态，不自动重试模型请求').toHaveLength(1);
  },
);
