/**
 * 测试用的模块解析钩子。
 * 源码里的相对引用是不带扩展名的（Next 会自己解析），而 `node --test` 直接跑 .ts
 * 要求显式扩展名。这里只在解析失败时补一次 .ts / index.ts，不改动源码写法。
 */
const EXT_SUFFIXES = ['.ts', '/index.ts'];

export async function resolve(specifier, context, next) {
  try {
    return await next(specifier, context);
  } catch (error) {
    if (!specifier.startsWith('.')) throw error;
    for (const suffix of EXT_SUFFIXES) {
      if (specifier.endsWith(suffix)) continue;
      try {
        return await next(specifier + suffix, context);
      } catch {
        // 继续尝试下一个后缀
      }
    }
    throw error;
  }
}
