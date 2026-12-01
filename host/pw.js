/**
 * 审批密码的散列工具（v0.9.2）
 *
 * 密码只用来挡住「AI 自己点允许」，不加密任何数据，所以存的是加盐 SHA-256，
 * 明文不落盘、也不上报给页面（页面只知道「有没有设过密码」）。
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/** 随机盐（16 字节 hex） */
export function newSalt() {
  return randomBytes(16).toString('hex');
}

/** 计算 hash = sha256('salt:password') 的 hex */
export function hashPassword(password, salt) {
  return createHash('sha256').update(`${String(salt)}:${String(password)}`).digest('hex');
}

/** 常量时间比较，长度不一致直接 false */
export function verifyPassword(password, salt, expected) {
  if (typeof password !== 'string' || !salt || !expected) return false;
  const got = Buffer.from(hashPassword(password, salt), 'hex');
  let want;
  try {
    want = Buffer.from(String(expected), 'hex');
  } catch (error) {
    return false;
  }
  if (got.length === 0 || got.length !== want.length) return false;
  return timingSafeEqual(got, want);
}
