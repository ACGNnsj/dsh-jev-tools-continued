# 发版流程（Release process）

> 维护者用；贡献者看 `README.md` 的「开发」一节即可。

## 一句话

**合并版本 PR → 在合并提交上打 tag → CI 自动发布 npm 与 GitHub Release。** 不需要在 npm 网页做 2FA 批准。

## 一次性配置

1. 在 npm 创建一个有该包发布权限的 **Automation** token。
2. 在 GitHub 仓库 → Settings → Secrets and variables → Actions 中保存为 `NPM_TOKEN`。
3. 包的 `publishingAccess` 保持 `tfa-required-unless-automation`：automation token 可以直发，普通 token 仍要 2FA。

workflow 不给 npm 配置 trusted publisher；`NPM_TOKEN` 负责上传，`id-token: write` 取得的 GitHub OIDC 身份负责给 `--provenance` 签名。两者互不替代。

> npm 已公告 bypass-2FA token 将于 **2027 年 1 月**失去直发权限。届时需要由有权限的人在 npm 网页配置 trusted publisher，并移除这条 token 发布路径。

## 标准流程

### 1. 准备版本 PR

从最新 `main` 开分支，不要直推 `main`：

```sh
git switch -c release/0.2.0
```

- 按 SemVer 更新 `package.json` 的 `version`；tag 必须与它一致。
- 更新 `CHANGELOG.md` **和** `CHANGELOG.en.md`，并用 `git hash-object CHANGELOG.md CHANGELOG.en.md` 重录 `CHANGELOG.i18n.yaml`。
- `test/release-notes.test.ts` 要求当前版本在两侧 CHANGELOG 都有小节。

本地先跑：

```sh
npm ci
npm test
node scripts/check-tarball.mjs
```

### 2. 合并 PR

等 Ubuntu / Windows 的 Node 24 与 Node 20 runtime-floor CI 全部通过后合并。

### 3. 在合并提交上打 tag

```sh
git switch main && git pull
git tag -a v0.2.0 -m "dsh-jev-tools-continued v0.2.0"
git push origin v0.2.0
```

### 4. CI 自动完成发布

`.github/workflows/release.yml` 被 `v*` tag 触发后：

1. 校验 tag 与 `package.json` 版本；
2. 跑 build / test / tarball 门禁；
3. 检查该版本是否已公开、是否已有 provenance；
4. 用 `NPM_TOKEN` 执行 `npm publish --provenance --access public`；
5. 直查 registry，确认版本与 attestation 都可见；
6. 用两侧 CHANGELOG 生成正文并发布（不是草稿）GitHub Release。

发布 job 只有 `contents: read + id-token: write` 并持有 npm secret；Release job 只有 `contents: write`，不接触 npm secret。

## 硬性规则

| 规则 | 为什么 |
|---|---|
| **不要本地 `npm publish`** | 本地直发没有这套 CI provenance，且已发布版本不能替换 |
| **先 tag，后发布** | 发布内容必须对应 tag 指向的提交 |
| **不要改 tag 后的 `package.json` 版本** | tag 与 manifest 不一致会在上传前失败 |
| **版本准备走 PR** | 让同一套 CI 先挡住问题 |
| **不要只改一侧 CHANGELOG / README** | 结构签名和 blob hash 会红 |
| **不要把 `NPM_TOKEN` 写进仓库或日志** | 它是有发布权限的长期凭据 |

## 已经是 public without provenance 怎么办

npm 不允许替换已发布版本。正常修法是**提升 patch 版本并重新打 tag**。

如果只是要给一个已经公开、无 provenance 的版本补 GitHub Release：

1. Actions → release → Run workflow；
2. **Use workflow from 必须选那个 tag**，不能选默认分支；
3. 勾选 `acknowledge_unprovenanced`。

这条恢复路径不会再上传 npm，只会跳过 provenance 闸门并发布 Release。tag push 无法满足该输入，所以常规发布保持严格。

## 只读核验

```sh
curl -s https://registry.npmjs.org/dsh-jev-tools-continued/<version>
curl -s -o /dev/null -w '%{http_code}\n' \
  https://registry.npmjs.org/-/npm/v1/attestations/dsh-jev-tools-continued@<version>
npm pack dsh-jev-tools-continued@<version> --cache <新目录> --prefer-online
gh release view vX.Y.Z
```

registry 元数据与 attestation 都应返回 200；tarball 的 sha1 要与本次构建一致。刚发布时 npm 处理与 CDN 传播可能滞后（0.2.2 实测：publish 返回后约 78 秒版本才可见，attestation 更晚），workflow 已做 15 分钟有界重试，不要重复 publish 同一版本——版本一旦可见，在 tag 上重新 dispatch 该 workflow 即可补发 Release，不会再次上传。

## 出问题时

| 现象 | 处理 |
|---|---|
| `tag ... does not match package.json version` | 修正 tag 或 manifest 后重新触发 |
| `E401` / `ENEEDAUTH` | 检查 `NPM_TOKEN` 是否存在、是否属于有发布权限的 automation token |
| `EOTP` | token 不是 automation 类型，或包的 `publishingAccess` 配置不允许 automation 绕过 |
| provenance 相关错误 | 检查 job 是否有 `id-token: write`，publish 是否带 `--provenance` |
| `public without provenance` | 换 patch 版本重发；或按上文仅补 Release |
| `test/docs.test.ts` 报 hash / 结构签名不符 | 同步两侧文档并重录对应 `*.i18n.yaml` |
| 刚发布仍拉不到 tarball | 等 CDN 传播后重试，不要重发同版本 |

## 相关文件

- `.github/workflows/release.yml` — 实际发布逻辑。
- `scripts/release-notes.ts` — 从两侧 CHANGELOG 生成 Release 正文。
- `CHANGELOG.md` / `CHANGELOG.en.md` / `CHANGELOG.i18n.yaml` — Release 正文及一致性记录。
- `README.md`「开发」一节 — 摘要；本文为准。
