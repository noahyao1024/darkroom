// Which cloud service makes the videos (design §5.4): the facts come from the server, the words are here.
import { h, providerName } from './util.js';
import { S } from './store.js';

// A server from before there was a choice says nothing about it: that one is Venice.
const VENICE = { id: 'venice', name: 'Venice', key_prefix: null, text_to_video: true, remote_delete: true, retention_days: null, charge: 'on_submit' };

/** The provider new videos go to. */
export const provider = () => S.state?.cloud?.provider || VENICE;
export { providerName };

const COPY = {
  venice: {
    topup: 'https://venice.ai/settings/api',
    steps: () => h`<li>在 <a href="https://venice.ai" target="_blank" rel="noopener noreferrer">venice.ai</a> 注册并充值（最低 $5）</li><li>在 Settings → API 新建一个 key</li>`,
    where: '在 venice.ai 的 Settings → API 新建一个 key，粘贴到这里。',
  },
  openuncensored: {
    topup: 'https://openuncensored.com/credits',
    // Buying credit there makes a new key unless told otherwise, and a clip is only visible to the key that made it.
    topupNote: '充值时勾选「Add to a key I already have」，加到现在这个 key 上。',
    resendNote: '重试会先查它的列表：有这段就接着取，没有才重新提交。',
    keyNote: '换 key 之前先等进行中的视频做完：成片只有提交时用的那个 key 取得回来。充值时勾选「Add to a key I already have」，就不用换 key。',
    steps: () => h`<li>在 <a href="https://openuncensored.com/credits" target="_blank" rel="noopener noreferrer">openuncensored.com/credits</a> 购买额度（预付，最低 $5，不用注册）</li><li>页面会给出一个 ou- 开头的 key，只显示一次，先复制下来</li>`,
    where: '在 openuncensored.com/credits 购买额度后会得到一个 ou- 开头的 key（只显示一次），粘贴到这里。',
  },
};
const copy = (id) => COPY[id || 'venice'] || { topup: null, steps: () => '', where: '把这个服务的 API key 粘贴到这里。' };

/** The first steps of getting a key, as <li>s. */
export const keySteps = () => copy(provider().id).steps();
/** One line on where a key comes from. */
export const keyWhere = () => copy(provider().id).where;
/** Where the provider of a job takes more money. */
export const topupUrl = (id) => copy(id).topup;
/** What to mind when adding money there, if anything. */
export const topupNote = (id) => copy(id).topupNote || '';
/** What 「重试」 does with a create that may have been taken. */
export const resendNote = (id) => copy(id).resendNote || '重试会重新提交，可能重复收费。';
/** What to mind before replacing the active provider's key, if anything. */
export const keyNote = () => copy(provider().id).keyNote || '';

/** What a key test found, in words. `saved` is for right after saving it. */
export function keyTestText(r, { saved = false } = {}) {
  const { name } = provider();
  const lead = saved ? 'key 已保存，' : '';
  if (r.ok) return `${lead}测试通过${saved ? '' : `，${name} 接受这个 key`}${typeof r.remaining_usd === 'number' ? `，余额 $${r.remaining_usd.toFixed(2)}` : ''}。`;
  if (r.code === 'key_invalid') return saved ? `key 已保存，但 ${name} 不接受它。` : `${name} 不接受这个 key。`;
  return saved ? `key 已保存，但现在连不上 ${name}。` : `现在连不上 ${name}。`;
}
