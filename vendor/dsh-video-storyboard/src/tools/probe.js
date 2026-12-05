/**
 * tools/probe.js — `video_probe` 的 execute。
 *
 * 只读容器头，**不下载**：probe 的全部价值就是"便宜"。链接走 probeUrl（只解析），
 * 本地走 probeVideo（几毫秒）。下载 7 MB 再读头，这个工具就没有意义了。
 */

import { probeVideo } from '../storyboard/probe.js';
import { formatProbe, formatRemoteProbe } from '../storyboard/format.js';
import { probeInput } from '../storyboard/source.js';
import { isHttpUrl } from '../storyboard/url.js';

export async function execute(ctx, args) {
  if (!args?.input) throw new Error('input is required');
  const fetchOptions = { cookies: args.cookies, allowAnonymous: args.allowAnonymous === true };
  const got = await probeInput(args.input, fetchOptions);
  if (got.remote) return { text: formatRemoteProbe(got.remote) };
  const info = got.local ?? { ...(await probeVideo(args.input)), path: args.input };
  return { text: await formatProbe(info) };
}

