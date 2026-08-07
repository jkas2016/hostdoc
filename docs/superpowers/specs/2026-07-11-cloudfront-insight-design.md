# 발행 페이지 인사이트 — cloudfront 슬라이스 (`hostdoc insight <code>`)

- **이슈**: [#43](https://github.com/jkas2016/hostdoc/issues/43) — 발행 페이지 방문 통계, 접근 로그 기반, 세 모드 대칭
- **날짜**: 2026-07-11
- **모드 영향**: 이번 스펙은 **cloudfront 모드만** (수직 슬라이스 = MVP). s3-website·self-hosted는 각자 후속 스펙
- **선행 결정**: 서버사이드 접근 로그 방식(A) 확정 — JS 비콘(B)은 HTML 원본 훼손 + 서버 필요라 hostdoc 철학 위반(이슈에서 배제)

## 범위 (이 스펙)

첫 슬라이스는 **cloudfront 한 모드를 로깅 활성화부터 조회까지 끝단**으로 완성한다. Acceptance criteria의 "최소 cloudfront에서 문서별 히트 수 표 출력"과 일치.

- **지표**: 문서별 총 **히트 수** + **근사 순방문자**(고유 client IP) + 봇/프리페치 필터. (referer·지역·시간대 대시보드는 Non-goal)
- **조회 계층**: **CLI 직접 파싱**만 (추가 인프라 0). Athena는 후순위 별도 이슈.

## 결정 사항 (브레인스토밍 확정)

### D1. CloudFront 로깅은 표준 로그 **v2 (delivery 파이프라인)** 로 확정

v1 legacy(`logging_config`)와 v2(CloudWatch vended-logs delivery)를 비교한 결과, **hostdoc 아키텍처에는 v2가 정답**이다.

| | v1 legacy `logging_config` | **v2 delivery (채택)** |
|---|---|---|
| 로그 버킷 권한 | **S3 ACL 필수**(`awslogsdelivery`에 FULL_CONTROL) | **버킷 정책**(`delivery.logs.amazonaws.com`), ACL 불필요 |
| 필드 | 전체 고정 | **필드 선택 가능** |
| 파티셔닝 | 파일명 날짜만 | 파일명 날짜 + hive/경로 파티션 |
| Terraform | 배포 리소스 내 블록 1개 | 리소스 3종 + 버킷 정책 |
| 과금 | S3 스토리지만 | S3 배달 무료, 스토리지만 (Parquet만 예외) |

**근거**: hostdoc cloudfront는 **private S3 + OAC + 하드닝 버킷**([#20](https://github.com/jkas2016/hostdoc/issues/20))이다. 모던 S3 기본값은 ACL 비활성(bucket-owner-enforced)인데 v1 legacy는 로그 버킷에 ACL을 요구해 이 보안 태세와 충돌한다. v2는 버킷 정책 기반이라 ACL 없이 동작하고, 필드 선택으로 필요한 필드만 남겨 로그 크기·PII를 줄인다.
공식 문서: [Configure standard logging (v2)](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/standard-logging.html), [legacy(v1)](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/standard-logging-legacy-s3.html).

### D2. 전용 로그 버킷 + 30일 자동 만료

- 콘텐츠 버킷과 **분리된 전용 로그 버킷**을 Terraform으로 신규 생성(served content에 로그가 섞이지 않게). private, 버킷 정책으로 delivery 서비스 쓰기만 허용.
- S3 lifecycle로 **30일 후 자동 만료** — 비용 상한 + PII 최소화. insight 기본 스캔 범위와 자연히 일치(30일 지난 로그는 애초에 없음).

### D3. 로깅 필드 최소셋

delivery `recordFields`로 다음만 선택: `date`, `time`, `c-ip`, `cs-uri-stem`, `sc-status`, `cs(User-Agent)`, `x-edge-result-type`. (referer·cookie 등 미로깅 → PII·크기 최소)

## 로그 포맷 (검증됨)

v2 w3c/S3 출력은 legacy와 동일한 **gzip + 탭 구분 W3C**:
- 파일: gzip(`.gz`), 파티션 경로 `.../<DistributionId>/<yyyy>/<MM>/<dd>/<HH>/...`
- 각 파일: 헤더 2줄(`#Version`, `#Fields`) + 탭 구분 레코드, 시간순 보장 안 됨
- 특수문자 URL 인코딩(공백=`%20` 등) → 파싱 시 디코드
- 필드는 `#Fields` 헤더로 위치를 **동적 매핑**(고정 인덱스 가정 금지 — 필드셋이 바뀌어도 안전)

## 설계

### 변경 대상

**프로비저닝 (Terraform, 로컬 전용)**
- `infra/main.tf` — ① 전용 로그 버킷(private, 버킷 정책 = delivery 서비스 쓰기, 30일 lifecycle) ② `aws_cloudwatch_log_delivery_source`(distribution ARN, `log_type=ACCESS_LOGS`) ③ `aws_cloudwatch_log_delivery_destination`(로그 버킷, `output_format="w3c"`) ④ `aws_cloudwatch_log_delivery`(source↔destination, `record_fields`=최소셋, `s3_delivery_configuration` 파티션). delivery API는 us-east-1.
- `infra/outputs.tf` — `log_bucket_name` output 추가
- `infra/variables.tf` — 필요 시 `log_retention_days` 변수(기본 30)

**config / init**
- `src/lib/config.ts` — `Config`에 `logBucket?: string` 추가(cloudfront 전용). mode 파생 로직 무변경.
- `src/commands/init.ts` — `readTerraformOutputs`에서 `log_bucket_name`을 읽어 `cfg.logBucket`에 저장. **하위호환**: 기존(로그 없는) infra에는 이 output이 없으므로 **optional**로 처리(없으면 insight가 안내 메시지).

**조회 계층 (신규)**
- `src/lib/cflog.ts` — 순수 파서. 입력: gzip 버퍼(또는 해제된 텍스트). `#Fields` 헤더로 컬럼 매핑 → 레코드 배열. URL 디코드. 네트워크·AWS 의존 없음(단위 테스트 용이).
- `src/lib/insight.ts` — 집계 로직(순수): 레코드 + `code` → `{ hits, uniqueVisitors, since, until }`. `cs-uri-stem`이 `/<code>/`로 시작 필터, `c-ip` set으로 순방문자 근사, User-Agent 봇 패턴 + `x-edge-result-type` 프리페치성 제외.
- `src/commands/insight.ts` — `runInsight({ code, days?, since?, profile? } & Overrides)`. `resolveConfig`로 cloudfront config 확인(아니면 명확한 에러). `logBucket` 없으면 "재프로비저닝 필요" 안내. 로그 버킷에서 날짜 파티션 prefix로 객체 나열(기본=전체≈30일, `--days`/`--since`로 축소) → 각 gz get → `cflog.parse` → `insight.aggregate` → 표 출력.
- `src/index.ts` — `insight <code>` 커맨드 등록(`withCommon` + `--days`/`--since`).
- 로그 버킷 읽기: 콘텐츠 버킷과 다른 버킷이므로 `S3Backend`(bucket 바인딩)를 **로그 버킷으로 별도 인스턴스화**하거나 소형 전용 리더 사용. 기존 발행/조회 backend와 분리 → `publish`/`list`/`rm` 무회귀.

**문서**
- `README.md` + 문서 — `insight` 사용법, **프라이버시 고지**(방문자 IP 저장·순방문자 근사에만 사용·최소 필드), 소급 불가·지연(수 분~수 시간) 고지, 기존 사용자 `provision` 재실행 안내.

### 출력 (예시)

```
$ hostdoc insight team/q1/report
team/q1/report  —  logging since 2026-07-11 (cloudfront)
  hits            128
  unique visitors ~34   (approx, by client IP)
  range           2026-07-11 → 2026-07-25 (14 log files scanned)
  note            CloudFront logs lag minutes–hours; bots/prefetch filtered.
```

### 기존 사용자 (소급)

로깅 리소스는 신규다. 기존 cloudfront 사용자는 `hostdoc provision` 재실행으로 로그 버킷+delivery를 추가해야 하고, **활성화 이후 트래픽만** 잡힌다. insight 출력에 "logging since"를 명시하고, `logBucket` 미설정 시 재프로비저닝을 안내한다.

## 테스트 (test-plan first)

`aws-sdk-client-mock` + gzip 픽스처, **네트워크·Terraform·AWS creds 없이**:

1. **`cflog.parse`** — 2줄 헤더 스킵, `#Fields` 동적 매핑, 탭 분리, URL 디코드, 빈/깨진 파일 graceful.
2. **`insight.aggregate`** — `/<code>/` prefix 필터(다른 code 배제), 히트 카운트, 고유 IP 순방문자, 봇/프리페치 제외, 중첩 slug(`team/q1/report`) 정확.
3. **`runInsight`** — S3 `ListObjectsV2`(날짜 파티션 prefix) + `GetObject`(gz 바디) 목킹 → 표 출력. cloudfront 아닌 config → 에러. `logBucket` 없음 → 재프로비저닝 안내. `--days`/`--since` 범위 축소가 나열 prefix에 반영.
4. **회귀** — `publish`/`list`/`rm` 무영향. CI(무 AWS·무 Terraform) 통과 유지.

## 비목표 (이 스펙)

- s3-website·self-hosted 로그(각자 후속 스펙 — 로그 소스·포맷이 전혀 다름).
- JS 비콘/HTML 주입, 실시간 대시보드, 서드파티 분석, Athena 리치 분석(referer/지역/시간대).
- 로그 파일 자체의 서드파티 반출.

## 리스크

| Risk | Mitigation |
|---|---|
| 소급 불가 | `provision` 재실행 경로 + "logging since" 명시 |
| 로그 지연(수 분~수 시간) | 실시간 배제 Non-goal, 출력에 지연 고지 |
| 방문자 IP 저장(프라이버시) | 문서 고지, IP는 순방문자 근사에만, 최소 필드, 30일 만료 |
| 고트래픽 시 CLI 파싱 느림 | 날짜 파티션으로 스캔 축소, `--days`/`--since`, Athena 후순위 |
| 순방문자 정밀도 한계 | IP 근사임을 출력 명시, 봇/프리페치 필터 |
| 하위호환(기존 infra에 log output 없음) | `logBucket` optional, 미설정 시 안내 |

## 참고

- 코드: `infra/main.tf`·`infra/outputs.tf`, `src/commands/init.ts`, `src/lib/config.ts`(`Config`), `src/lib/backend.ts`(`S3Backend`), `src/lib/url.ts`·`src/lib/meta.ts`(`<code>/` prefix 모델)
- AWS 공식: [standard logging v2](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/standard-logging.html) · [legacy v1](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/standard-logging-legacy-s3.html) · [CloudFront pricing](https://aws.amazon.com/cloudfront/pricing/)(표준 로그 S3 배달 무료)
- 관련 이슈: [#41](https://github.com/jkas2016/hostdoc/issues/41)(self-hosted 모드), [#20](https://github.com/jkas2016/hostdoc/issues/20)(infra 하드닝)
