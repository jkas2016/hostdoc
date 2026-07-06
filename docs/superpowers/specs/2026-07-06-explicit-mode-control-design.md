# 명시적 mode 제어 + 함정 경고

- **이슈**: [#39](https://github.com/jkas2016/hostdoc/issues/39) — `HOSTDOC_BUCKET` env가 cloudfront config를 s3-website로 override 못함 (mode가 domain에서 파생되어 silent)
- **날짜**: 2026-07-06
- **모드 영향**: 세 모드 공통 (mode 파생/precedence 로직). 발행·조회 동작 자체는 무변경

## 문제

mode는 저장되지 않고 **병합된 config에서 파생**된다([`src/lib/config.ts`](../../../src/lib/config.ts) `resolveConfig`): `domain`+`distributionId` → `cloudfront`, `serveRoot` → `self-hosted`, 그 외 `bucket`+`region` → `s3-website`. Precedence는 `flags > HOSTDOC_* env > config.json`인데, precedence는 **필드 단위로 병합**되고 mode는 **병합 결과**에서 파생된다.

문제는 이 조합 하나다: 설정파일이 완전한 cloudfront config(`domain`+`distributionId`)인데, 사용자가 env/flag로 `bucket`+`region`만 얹는 경우. `bucket`은 cloudfront에서도 정상 필드(비공개 S3 오리진)라 병합 결과에 `domain`이 그대로 살아있고, mode는 `cloudfront`로 파생된다. 사용자가 준 `bucket`은 URL/mode 관점에서 **조용히 무시**된다.

```bash
# ~/.config/hostdoc/config.json = { domain, distributionId }  (cloudfront)
HOSTDOC_BUCKET=demo-bucket HOSTDOC_REGION=us-east-1 hostdoc publish ./x.html --dry-run
# 기대: http://demo-bucket.s3-website-...   실제: https://shared.example.com/... (cloudfront)
```

### 근본 원인

1. **s3-website로 강제할 수단이 없다.** `domain`을 *지우는* env/flag가 없어, cloudfront config를 가진 사용자가 일회성으로 s3-website를 강제할 방법이 없다. 유일한 우회는 `XDG_CONFIG_HOME`을 빈 디렉터리로 격리하는 것.
2. **조용하다.** 경고·에러 없이 예상과 다른 mode로 실행된다. CLAUDE.md는 `HOSTDOC_*`가 config를 override해 "bring-your-own infra를 가리킬 수 있다"고 문서화하는데, mode를 결정하는 필드는 이 약속이 깨진다 = footgun.

`resolveConfig`는 이미 "조용히 mode를 고르지 말고 드러내라" 철학을 갖는다(serveRoot+AWS 혼용 에러 [config.ts:100](../../../src/lib/config.ts), domain XOR distributionId 에러 [config.ts:112](../../../src/lib/config.ts)). 남은 이 한 케이스만 그 철학에서 벗어나 있다.

## 기대 동작

1. **강제(B):** `--mode` / `HOSTDOC_MODE`로 mode를 명시하면, 병합된 필드와 무관하게 그 mode로 못 박는다.
2. **드러냄(D):** mode 강제 시 안 쓰는 필드를 무시하면 그 사실을, mode 미지정인데 higher-precedence `bucket`이 lower-precedence `domain`에 가려지면 그 함정을 stderr로 경고한다. 정상 진행은 유지(에러로 막지 않음).

## 설계

### 변경 대상

- `src/lib/config.ts` — `Overrides`에 `mode` 추가, `pick` 헬퍼(출처 레벨 추적), `resolveConfig` mode 강제 분기 + 경고, `warn` 주입 파라미터
- `src/index.ts` — `--mode <mode>` 전역 옵션 등록, 커맨드들이 `Overrides`로 전달
- `test/config.test.ts` — mode 강제/무시-경고/함정-감지/회귀 케이스
- `README.md` + config 문서 — `--mode`/`HOSTDOC_MODE` 문서화

### ① `--mode` / `HOSTDOC_MODE` (B)

- 값: `s3-website` | `cloudfront` | `self-hosted` (**세 모드 전부**, 대칭). 그 외 값은 명확한 에러.
- Precedence: `--mode` flag > `HOSTDOC_MODE` env. **파일에 저장하지 않는다** — mode는 파생값 원칙 유지(`resolveConfig`는 파일의 `mode` 필드를 읽지 않는다).
- mode 미지정 시: **기존 파생 로직 그대로**(하위호환 100%).

### ② mode 강제 시 검증·무시 규칙

강제한 mode의 필수 필드만 검사하고, 그 mode에 안 쓰는 필드가 병합 결과에 남아있으면 **무시 + 경고**한다.

| 강제 mode | 필수 필드 | 안 쓰는 필드가 있으면 |
|---|---|---|
| `s3-website` | `bucket` + `region` | `domain`·`distributionId`·`serveRoot` → 무시 + 경고 / 필수 부족 → 에러 |
| `cloudfront` | `bucket` + `region` + `domain` + `distributionId` | `serveRoot` → 무시 + 경고 / 필수 부족 → 에러 |
| `self-hosted` | `serveRoot` | `bucket`·`region`·`domain`·`distributionId` → 무시 + 경고 / 필수 부족 → 에러 |

즉 mode 강제는 기존 "혼용은 에러"(serveRoot+AWS) 규칙보다 **약한 우선순위** — 명시적으로 mode를 골랐으니 혼용을 에러 대신 "무시 + 경고"로 완화한다. 이슈의 핵심 시나리오(`HOSTDOC_MODE=s3-website`로 cloudfront config를 눌러 s3-website 강제)가 여기서 풀린다.

### ③ 함정 자동 감지 (D)

mode 미지정 + 최종 파생 mode가 `cloudfront` + `bucket`이 `domain`보다 **높은 precedence**에서 온 경우 → shadow 경고. 감지하려면 각 필드의 출처 레벨이 필요한데, 현재 `??` 병합은 그 정보를 버린다. 작은 헬퍼로 추적한다:

```ts
// level: 낮을수록 우선 (flag=0, env=1, file=2, 없음=3)
function pick<T>(flag: T | undefined, env: T | undefined, file: T | undefined):
  { value: T | undefined; level: number } {
  if (flag !== undefined) return { value: flag, level: 0 };
  if (env  !== undefined) return { value: env,  level: 1 };
  if (file !== undefined) return { value: file, level: 2 };
  return { value: undefined, level: 3 };
}
```

`bucket.level < domain.level`(bucket을 더 높은 우선순위로 줬는데) && 최종 mode가 cloudfront → 경고:
`warning: 'bucket' set at higher precedence than 'domain', but domain resolves mode to cloudfront. Use --mode s3-website to force s3-website.`

### ④ 경고 흘리는 방식 (순수성·테스트)

`resolveConfig`를 순수하게 유지하기 위해 경고 출력을 주입한다:

```ts
export function resolveConfig(flags: Overrides, opts?: { warn?: (msg: string) => void }): Config
// 기본 warn = (m) => process.stderr.write(`hostdoc: ${m}\n`)
```

기존 호출부 `resolveConfig(flags)`는 무변경으로 동작(경고는 기본 stderr). 테스트는 `warn`에 배열 push 콜백을 주입해 경고를 검증한다. 경고는 **stderr 전용** — stdout의 발행 링크를 오염시키지 않는다.

## 테스트 계획 (TDD: 먼저 작성)

`test/config.test.ts` (전부 AWS·네트워크·Terraform 없음, 기존 env-주입 방식):

1. `HOSTDOC_MODE=s3-website` + 파일 cloudfront(`domain`+`distributionId`) + `bucket`/`region` 존재 → mode `s3-website`, 경고 1건(domain/distribution 무시)
2. `--mode s3-website`인데 `bucket`/`region` 없음 → 에러
3. `--mode cloudfront`인데 `domain`/`distributionId` 부족 → 에러
4. `--mode self-hosted` + serveRoot + 잔여 AWS 필드 → self-hosted, 경고 1건
5. 함정 감지: env `bucket`/`region` + 파일 `domain`/`distributionId`, mode 미지정 → cloudfront + shadow 경고 1건
6. 회귀: mode 미지정 & 함정 아님(순수 s3-website, 순수 cloudfront, self-hosted) → 경고 0건
7. `--mode foo`(잘못된 값) → 명확한 에러
8. Precedence: `--mode` flag가 `HOSTDOC_MODE` env를 이김

## Non-goals

- **Override 의미 변경(방향 C)**: higher-precedence `bucket`이 자동으로 mode를 뒤집게 하는 것 — 채택 안 함. `bucket`은 cloudfront에서도 정상 필드라 더 놀랍고 위험. 대신 명시적 `--mode`(B) + 경고(D)로 해결.
- **발행 시 항상 mode 출력**: `hostdoc config`가 이미 mode를 출력. 발행 흐름엔 함정 경고만 얹고 상시 출력은 노이즈라 제외.
- 파일에 `mode` 저장 / mode 파생 원칙 변경.

## Acceptance criteria

- [ ] `HOSTDOC_MODE=s3-website`(또는 `--mode`)로 cloudfront config에서 s3-website를 강제할 수 있다
- [ ] 강제 시 무시된 필드를 stderr로 경고한다 (정상 진행 유지)
- [ ] mode 미지정 시 함정(higher-precedence bucket이 domain에 가려짐)을 stderr로 경고한다
- [ ] mode 미지정 & 함정 아닌 기존 경로는 경고 없이 무변경 (회귀 없음)
- [ ] stdout 발행 링크는 경고에 오염되지 않는다
- [ ] CI는 AWS creds·네트워크·Terraform 없이 통과 유지

## References

- `src/lib/config.ts` — `resolveConfig`, mode 파생 + precedence, 기존 "surface, don't silently pick" 가드(serveRoot+AWS, domain XOR distributionId)
- `src/commands/config.ts` — `describeConfig`(이미 resolved mode 출력)
- `src/index.ts` — 전역 옵션·`Overrides` 전달 지점
- CLAUDE.md → Architecture(mode 파생), Config precedence
- 이슈 #39 (4가지 방향 중 B+D 채택, C 기각)
