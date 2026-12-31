import path from 'node:path';
import { describe, test, assert } from '../harness.mjs';
import { isInside, normalizePath, relativeInside, safeResolve, toPosix } from '../../lib/core/fs-safe.js';
import { classifyWriteTarget, isWriteAllowedForRole, ROLE_WRITE_SCOPE } from '../../lib/core/paths.js';

describe('路径安全', () => {
  test('拒绝目录逃逸', () => {
    assert.throws(() => safeResolve('/tmp/root', '../outside'), (e) => e.code === 'PATH_ESCAPE');
    assert.throws(() => safeResolve('/tmp/root', 'a/../../outside'), (e) => e.code === 'PATH_ESCAPE');
  });

  test('拒绝绝对路径', () => {
    assert.throws(() => safeResolve('/tmp/root', '/etc/passwd'), (e) => e.code === 'PATH_ESCAPE');
  });

  test('允许根内的相对路径', () => {
    const resolved = safeResolve('/tmp/root', 'a/../b/c.md');
    assert.ok(resolved.endsWith(path.join('b', 'c.md')));
  });

  test('前缀判定不误判同名目录', () => {
    assert.equal(isInside('/tmp/正文', '/tmp/正文备份'), false);
    assert.equal(isInside('/tmp/正文/a.md', '/tmp/正文'), true);
    assert.equal(isInside('/tmp/正文', '/tmp/正文'), true);
  });

  test('Windows 下大小写不敏感', () => {
    assert.equal(isInside('C:\\Abc\\X.md', 'c:\\abc'), true);
  });

  test('relativeInside 在目录外返回 null', () => {
    assert.equal(relativeInside('/tmp/other', '/tmp/root'), null);
    assert.equal(relativeInside('/tmp/root/a/b', '/tmp/root'), 'a/b');
  });

  test('归一化与分隔符统一', () => {
    assert.equal(toPosix('a\\b\\c'), 'a/b/c');
    assert.ok(normalizePath('.').length > 0);
  });
});

describe('真相源目录与角色写集', () => {
  const root = path.resolve('/tmp/inkwell-fs-test');
  test('真相源目录被识别', () => {
    assert.equal(classifyWriteTarget(root, path.join(root, '正文', 'a.md')).blocked, true);
    assert.equal(classifyWriteTarget(root, path.join(root, '设定', '角色', 'a.md')).blocked, true);
    assert.equal(classifyWriteTarget(root, path.join(root, '账本', 'a.json')).blocked, true);
    assert.equal(classifyWriteTarget(root, path.join(root, '.inkwell', 'staging', 'a.md')).blocked, false);
  });

  test('写手只能写草稿区', () => {
    assert.equal(isWriteAllowedForRole(root, 'inkwell-writer', path.join(root, '.inkwell', 'staging', 'a.md')), true);
    assert.equal(isWriteAllowedForRole(root, 'inkwell-writer', path.join(root, '正文', 'a.md')), false);
    assert.equal(isWriteAllowedForRole(root, 'inkwell-writer', path.join(root, '账本', 'a.json')), false);
  });

  test('账本管理员可写账本与镜像', () => {
    assert.equal(isWriteAllowedForRole(root, 'inkwell-keeper', path.join(root, '账本', 'a.json')), true);
    assert.equal(isWriteAllowedForRole(root, 'inkwell-keeper', path.join(root, '追踪', 'a.json')), true);
    assert.equal(isWriteAllowedForRole(root, 'inkwell-keeper', path.join(root, '正文', 'a.md')), false);
  });

  test('每个角色都有写集定义', () => {
    assert.equal(Object.keys(ROLE_WRITE_SCOPE).length, 8);
  });
});