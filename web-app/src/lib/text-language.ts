import i18n from '@/i18n/setup'

const CJK = /[\u3400-\u9fff\u3000-\u303f\uff00-\uffef]/

/**
 * 一段「别人写的原文」能不能直接当界面文案用。
 *
 * 说这话的不是界面：Runtime 的 `message` 与原生命令的错误串都固定用它们自己那一种语言写，
 * 不随界面走。中文原文落到非中文界面就是噪声——读不出原因，也看不出这是原文——所以这一向挡掉。
 * 反向不挡：中文界面里的英文原文通常是 OS/工具的技术错误（`Permission denied: ...`），
 * 它是这条诊断唯一的证据，挡掉就只剩一句笼统的本地化文案。
 * ponytail: 单向判定，依赖 CJK 范围；哪天原文改由界面语言协商（或开始只发 code）就改成按 code 走词条。
 */
export const isTextInUiLanguage = (value: string): boolean =>
  !CJK.test(value) || i18n.language.toLowerCase().startsWith('zh')

/**
 * toast 描述里的原生错误详情。
 *
 * 这些 toast 的标题已经是本地化文案，详情只是补充；跨语言时返回 `undefined` 让标题独自成立，
 * 而不是把一句读不懂的中文挂在英文标题下面。原文仍在日志里（见 src-tauri 的 log）。
 */
export const nativeErrorDetail = (error: unknown): string | undefined => {
  const text = error instanceof Error ? error.message : String(error ?? '')
  return text && isTextInUiLanguage(text) ? text : undefined
}
