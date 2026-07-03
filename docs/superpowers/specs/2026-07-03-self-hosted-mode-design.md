# Spec: `self-hosted` 모드 — 내 NAS/PC + 내 공인 IP로 발행 (Phase 1 MVP)

- **Issue**: [#41](https://github.com/jkas2016/hostdoc/issues/41)
- **Date**: 2026-07-03
- **Branch**: `feat/41-self-hosted-mode`
- **Scope**: Phase 1 (MVP, 기존 웹서버 가정). Phase 2(자동 설치)·Phase 3(NAS/Windows/DDNS)는 별도 spec.

## Problem

hostdoc는 로컬 HTML을 **사용자 본인 AWS**에 올려 짧은 링크를 돌려준다. 호스팅 모드는
`s3-website`(퍼블릭 버킷, HTTP)·`cloudfront`(프라이빗 S3+OAC+CloudFront, HTTPS) 두 가지이며
`resolveConfig()`(`src/lib/config.ts`)에서 *파생*된다.

AWS 계정 없이 **이미 외부로 열어둔(또는 열 예정인) 개인 NAS/PC**를 가진 사용자가 상당수다.
이들은 클라우드에 올리지 않고 **자기 머신 + 자기 공인 IP**로 같은 "publish → 지속 링크 공유"
UX를 원한다. 이를 위해 세 번째 호스팅 모드 **`self-hosted`** 를 추가한다.

핵심 걸림돌: publish/list/rm이 현재 S3에 **하드코딩**돼 있다. `runPublish`가 `S3Client`를 직접
받아 `putObject(s3, bucket, key, …)`를 호출하고, list/rm도 `makeS3`+`listKeys`/`deleteKeys`/
`getJson`를 직접 부른다. CLAUDE.md의 "two hosting modes, one code path"를 3모드에서 실제로
성립시키려면 이 결합을 먼저 끊어야 한다.

## Goal

기존 웹서버가 `serveRoot`를 서빙하는 환경에서 `hostdoc publish <path>`가 **로컬 파일시스템에
배포**하고 **내 호스트 기반 지속 링크**를 반환한다. `host`(DDNS/도메인/고정 IP) 미설정 시 공인
IP를 자동 감지해 링크를 만들되 "IP 변경 시 링크 무효화" 경고를 낸다. `list`/`open`/`rm`이
클라우드 모드와 동일한 UX로 동작한다. 배포 사이트에서 `/_meta/…`(및 `/_*`) 접근이 차단되고
트레일링슬래시/확장자 없는 경로에 `index.html`이 서빙되도록 하는 **수동 웹서버 설정 스니펫**을
출력한다. 자동 설치는 하지 않는다(Phase 2).

## Key Insight (왜 변경이 감당 가능한가)

1. **S3 결합면이 작다.** publish/list/rm이 S3에 대해 하는 일은 정확히 5개 연산 —
   `put`/`list`/`exists`/`delete`/`getJson` — 이고 모두 첫 인자가 `(s3, bucket)`이다. 이
   `(s3, bucket)`을 백엔드 인스턴스에 묶으면 커맨드는 `<code>/…` 키스페이스만 알면 된다.
2. **`open.ts`는 이미 S3를 안 탄다.** `resolveConfig`+`buildPublicUrl`만 쓰므로 무변경.
3. **cloudfront invalidation은 이미 모드 가드 뒤에 있다.** `cfg.mode === "cloudfront"` 분기라
   self-hosted는 자연히 skip — 별도 작업 불필요.
4. **key는 이미 posix `/` 키스페이스다.** `LocalFsBackend`는 이 key를 OS 경로로 변환만 하면
   S3와 동일한 `<code>/…`·`_meta/…` 레이아웃을 파일시스템에 그대로 재현한다.
5. **Content-Type은 self-hosted에서 백엔드 밖 관심사다.** 정적 웹서버(Caddy/nginx)가 확장자로
   추론하므로 `LocalFsBackend.put`은 `contentType`을 무시하고 파일만 기록한다.

## Decisions

### 스토리지 백엔드 추상화 (신규 `src/lib/backend.ts`)

- 최소 인터페이스 — `<code>/…` + `_meta/…` 키스페이스에 대한 5개 연산:

  ```ts
  export interface StorageBackend {
    put(key: string, body: Buffer, contentType: string): Promise<void>;
    list(prefix: string): Promise<string[]>;
    exists(prefix: string): Promise<boolean>;
    delete(keys: string[]): Promise<void>;
    getJson<T = unknown>(key: string): Promise<T>;
  }
  ```

- **`S3Backend`**: 기존 `aws.ts`의 `putObject/listKeys/existsPrefix/deleteKeys/getJson`를
  `(s3, bucket)` 바인딩해 위임. **`aws.ts`는 손대지 않는다** → 기존 `aws.test.ts`·AWS-mock
  테스트가 그대로 통과(무회귀 전제). `makeCloudFront`/`invalidate`는 백엔드 밖(모드별 처리)에
  남긴다 — 스토리지 연산이 아니다.
- **`LocalFsBackend`**: 생성자에 `serveRoot`. 연산 매핑:
  - `put(key, body, _ct)` → `join(serveRoot, key)`에 `mkdir -p` 후 파일 기록. **contentType
    무시**(웹서버가 추론). key의 posix `/`는 `path.join`이 OS 구분자로 처리.
  - `list(prefix)` → `serveRoot`를 walk, **posix 상대경로가 `prefix`로 시작하는 파일** key
    목록 반환(S3 `ListObjectsV2` prefix 시맨틱과 동형). 디렉토리는 제외.
  - `exists(prefix)` → `list(prefix).length > 0`.
  - `delete(keys)` → 각 key 파일 삭제(없으면 무시), 삭제 후 빈 상위 디렉토리 정리.
  - `getJson(key)` → 파일 read + `JSON.parse`.
- **팩토리 `makeBackend(cfg, { profile }): StorageBackend`** — `self-hosted` → `LocalFsBackend`,
  그 외 → `S3Backend(makeS3(...), cfg.bucket)`. 커맨드는 이 팩토리만 부른다.
- **크로스플랫폼 key 정규화.** LocalFsBackend는 내부 OS 경로 ↔ posix key 변환을 한 곳
  (헬퍼)에서 처리해 Windows(`\`)에서도 key가 항상 posix `/`가 되도록 보장.

### 커맨드 리팩터 (`publish`/`list`/`rm`)

- `makeS3`+자유함수 호출을 `const backend = makeBackend(cfg, { profile })` +
  `backend.put/list/exists/delete/getJson`로 치환. `cfg.bucket` 참조는 백엔드 안으로 사라진다.
- `uniqueCode(s3, bucket)` → `uniqueCode(backend)`.
- cloudfront invalidation 분기(`cfg.mode === "cloudfront" && cfg.distributionId`)는 그대로 —
  self-hosted는 진입 안 함.
- **`open.ts` 무변경**(S3 미접촉).

### Config & 모드 파생 (`src/lib/config.ts`)

- `Mode`에 `"self-hosted"` 추가. `Config`의 `bucket`/`region`을 **optional로 완화**(self-hosted가
  생략) + 신규 필드:

  ```ts
  serveRoot?: string;         // 로컬 serve 디렉토리 (self-hosted 판별자)
  host?: string;              // DDNS/도메인/고정 IP; 미설정 시 공인 IP 자동감지
  port?: number;              // 비표준 포트
  scheme?: "http" | "https";  // 미설정 시 http (베어 IP), 호스트명+명시 시 https
  ```

- 새 오버라이드·env: `--serve-root`/`HOSTDOC_SERVE_ROOT`, `--host`/`HOSTDOC_HOST`,
  `--port`/`HOSTDOC_PORT`, `--scheme`/`HOSTDOC_SCHEME`. 정밀도(flags > env > file)와 "mode는
  파생, 저장 안 함" 유지.
- **파생 순서**: `serveRoot` 존재 → `self-hosted`(신규 판별자, 기존 두 분기보다 먼저 평가).
- **모호성 가드**: `serveRoot`와 `bucket|domain|distribution`이 **동시 설정** → 명확한 에러
  (기존 "부분 cloudfront 설정" 가드와 대칭). 두 인프라를 섞어 지정한 실수를 조용히 무시하지
  않는다.

### 호스트/URL 해석 (`src/lib/url.ts` + 신규 `src/lib/host.ts`)

핵심 아키텍처 결정: **`buildPublicUrl`은 동기·순수 유지.** `list.ts`가 행마다 호출하므로 async로
바꾸면 open/list에 파급이 크다. 공인 IP 감지(비동기 네트워크 호출)는 분리한다.

- 신규 `src/lib/host.ts`:
  - `detectPublicIp(): Promise<string>` — 외부 echo 서비스(예: `https://api.ipify.org`,
    폴백 `https://icanhazip.com`) fetch로 공인 IP 반환. 실패 시 "host를 설정하라"는 명확한
    에러.
  - `ensureHost(cfg): Promise<Config>` — self-hosted + `host` 미설정이면 `detectPublicIp()`로
    감지, **"동적 IP라 링크가 바뀔 수 있음" 경고를 한 번 출력**, `{ ...cfg, host: ip,
    scheme: cfg.scheme ?? "http" }` 반환. host가 이미 있으면 그대로. **s3/cloudfront는 no-op.**
- 커맨드 진입: `resolveConfig(flags)` → `await ensureHost(cfg)` → 이후 sync `buildPublicUrl`.
  list는 루프 **이전에 한 번** `ensureHost`로 host를 확정(행마다 감지하지 않음).
- `buildPublicUrl` self-hosted 분기:
  - `scheme`(기본 `http`) + `host` + 비표준 포트(`port`가 scheme 기본값과 다르면 `:port`
    부착) + `/${code}/`.
  - 베어 IP → `http`. 호스트명 + `scheme="https"` 명시 → `https`(Phase 1은 스킴만 반영;
    실제 HTTPS 종단은 사용자 웹서버 책임).

### `_meta` 보호 + index 동작 + 수동 스니펫 (신규 `src/lib/snippet.ts`)

- `caddySnippet(opts)` / `nginxSnippet(opts)` — 두 서버 모두 다음을 인코딩(= `infra/index-rewrite.js`
  패리티):
  1. **`/_*` 요청 403 차단**(`_meta` 등 protected prefix).
  2. **트레일링슬래시/확장자 없는 URI에 `index.html` 부착**(`try_files $uri $uri/index.html`
     / Caddy `try_files`).
  3. **디렉토리 리스팅 off**(nginx `autoindex off`, Caddy `file_server`는 기본 미표시).
  4. 도메인(호스트명) 지정 시 Caddy는 자동 HTTPS(Let's Encrypt) 주석 안내.
- 사이드카는 serveRoot에 기록되고 list/open/rm이 `LocalFsBackend`로 읽는다. `_meta/` 자체는
  스니펫 규칙(#1)이 웹 접근을 차단 — s3-website(bucket-policy)·cloudfront(index-rewrite.js)와
  동형의 3번째 방어선.

### `hostdoc setup` (self-hosted, Phase 1 = 설치 없음)

- `hostdoc setup --serve-root <path> [--host <h>] [--port <p>] [--scheme <s>] [--nginx | --caddy]`:
  1. `serveRoot` 디렉토리 생성(`mkdir -p`).
  2. config 저장(`mode: self-hosted`, serveRoot/host/port/scheme).
  3. **스니펫 출력** — 서버 선택 규칙: **기본 Caddy**. `--nginx` 명시 **또는** PATH에서 기존
     `nginx` 감지 시 nginx. `--caddy`로 nginx 감지를 무시하고 Caddy 강제.
  4. 보안/노출 경고 출력(관리 디렉토리만 서빙·리스팅 off·`_meta` 차단, 포트포워딩/방화벽은
     사용자 책임).
- 자동 다운로드·서비스 등록은 **하지 않음**(Phase 2).

## Non-goals (Phase 1)

- hostdoc이 콘텐츠를 직접 서빙하는 **상주 데몬**(내장 HTTP 서버). 서빙은 웹서버가 담당.
- **웹서버 자동 설치·구동·OS 서비스 등록**(Phase 2).
- **포트포워딩/방화벽/공유기 설정 자동화.** 네트워크 노출은 사용자 책임 — 경고·안내만.
- **베어 IP HTTPS 보장.** HTTPS는 해석 가능한 호스트명 + 사용자 웹서버 구성 시에만. 베어 IP는
  HTTP.
- **DDNS 자동 갱신 클라이언트** 내장(Phase 3).
- 기존 `s3-website`·`cloudfront` 동작 변경(백엔드 추상화는 현행 동작 보존이 전제).

## Testing (AWS·Terraform 없이)

**무회귀**: 기존 AWS-mock 테스트(`aws.test.ts`, publish/list/rm/setup/config/url 등) 전부 통과.
S3Backend가 `aws.ts`를 무수정 위임하므로 회귀 위험이 격리됨.

신규 테스트(테스트 먼저):
- `backend.test.ts` — `LocalFsBackend` put/list/exists/delete/getJson을 temp 디렉토리에 대해
  검증(중첩 key·posix 정규화·빈 디렉토리 정리·contentType 무시 포함).
- `config.test.ts`(확장) — `serveRoot` 기반 self-hosted 파생, flags>env>file 정밀도,
  serveRoot↔bucket/domain 모호성 가드.
- `url.test.ts`(확장) — self-hosted `buildPublicUrl`(host=IP→http, host=name+scheme=https,
  비표준 포트, code prefix).
- `host.test.ts` — `detectPublicIp`(fetch mock, 폴백·실패 경로), `ensureHost`(host 있음 no-op /
  없음 감지+경고 / s3·cloudfront no-op).
- `snippet.test.ts` — caddy·nginx 스니펫이 `/_*` 403 + index rewrite + 리스팅 off를 각 문법으로
  포함.
- publish/list/rm self-hosted **E2E** — temp serveRoot에 대해 발행→목록→삭제 사이클, 링크가
  host 기반으로 생성됨.
- `setup.test.ts`(확장) — self-hosted setup이 serveRoot 생성·config 저장·서버 선택 규칙
  (기본 Caddy / nginx 감지·`--nginx` / `--caddy` 강제)대로 스니펫 출력.

## Acceptance criteria

- [ ] 기존 웹서버가 `serveRoot`를 서빙하는 환경에서 `hostdoc publish <path>`가 로컬 fs에
      배포하고 내 호스트 기반 지속 링크를 반환한다.
- [ ] `host` 미설정 시 공인 IP를 감지해 링크를 만들되 "IP가 바뀌면 링크가 무효화될 수 있음"을
      경고한다.
- [ ] `list`/`open`/`rm`이 self-hosted 백엔드에서 클라우드 모드와 동일한 UX로 동작한다.
- [ ] 스니펫을 적용한 웹서버에서 `/_meta/…`(및 `/_*`) 접근이 차단되고, 트레일링슬래시/확장자
      없는 경로에 `index.html`이 서빙된다.
- [ ] `hostdoc setup --serve-root …`가 serveRoot 생성·config 저장 후 기본 Caddy(또는 nginx
      감지/`--nginx` 시 nginx) 스니펫과 보안 경고를 출력한다.
- [ ] 기존 `s3-website`·`cloudfront` 테스트가 전부 통과. CI는 AWS 크레덴셜·Terraform 없이 그대로
      통과.

## Risks

| Risk | Mitigation |
|---|---|
| 동적 가정용 IP로 링크가 쉽게 무효화 | 설정 host(DDNS/도메인) 우선, 자동감지 시 명시적 경고. Phase 3 DDNS 헬퍼 검토 |
| S3 결합 리팩터가 기존 두 모드에 회귀 유발 | S3Backend가 `aws.ts` 무수정 위임 + TDD(기존 AWS-mock 테스트 그대로 통과) |
| self-hosted에 `bucket`/`region` 없어 커맨드가 undefined 참조 | Config에서 optional로 완화하되 접근은 `makeBackend` 분기 뒤로 격리 — 커맨드는 `cfg.bucket`을 직접 안 봄 |
| 공인 IP echo 서비스 장애/응답형식 변동 | 1차·폴백 2개 서비스, 실패 시 "host 설정" 명확 에러. IP는 텍스트 trim으로만 파싱 |
| 크로스플랫폼 key(`\` vs `/`) 불일치 | LocalFsBackend가 OS경로↔posix key 변환을 단일 헬퍼로 강제, 테스트로 고정 |
| 베어 IP HTTPS 기대치 오설정 | HTTPS는 호스트명+사용자 웹서버 구성 시에만으로 명시. 스킴 기본 http |

## References

- 결합 지점: `src/commands/publish.ts`·`src/lib/aws.ts`(S3 5연산), `src/commands/list.ts`·`rm.ts`,
  `src/lib/config.ts`(모드 파생), `src/lib/url.ts`(URL 빌더), `src/lib/cloudfront.ts`(invalidation
  가드), `src/lib/meta.ts`(사이드카), `src/commands/setup.ts`(프로비저닝 대칭)
- `infra/index-rewrite.js` — `_meta` 보호·index rewrite 패리티 원본
- CLAUDE.md — "Two hosting modes, one code path" / 모드 파생 규칙 / `_meta/` 보호 두 방식
- Issue [#41](https://github.com/jkas2016/hostdoc/issues/41) — 브레인스토밍 확정: hostdoc 역할=디렉토리 배포 · 호스트=설정 우선+IP 자동감지 폴백 · 스니펫 Caddy 기본+nginx 옵션
