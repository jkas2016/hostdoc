# cloudfront 디렉터리 인덱스 301 리다이렉트

- **이슈**: [#44](https://github.com/jkas2016/hostdoc/issues/44) — 폴더 배포 시 trailing slash 없는 URL 흰 화면
- **날짜**: 2026-07-05
- **모드 영향**: cloudfront 전용 (s3-website는 변경 없음)

## 문제

cloudfront 모드로 배포한 폴더(멀티파일) 문서는 공유 링크에서 trailing slash가 빠지면 흰 화면이 된다.

현재 CloudFront Function(`infra/index-rewrite.js`)은 확장자 없는 URI(`/apple-game`)를 **내부 rewrite**로 `/apple-game/index.html`을 그대로 200 서빙한다. 이때 브라우저의 주소는 슬래시 없이 `/apple-game`으로 남고, `index.html`이 참조하는 상대경로 자산 `./assets/...`는 도메인 루트 `/assets/...`로 새어 403이 된다. 앱이 부팅하지 못하고 **콘솔 에러 없는 흰 화면**이 된다.

```
GET /apple-game            → 200 (index.html, 주소는 슬래시 없음)
GET /assets/index-*.js     → 403  (상대경로가 루트로 샘)
GET /apple-game/assets/... → 200  (슬래시 있으면 정상)
```

근본 원인은 엣지 라우팅이다. 앱은 상대경로로 올바르게 빌드되어 있어 수정 대상이 아니다.

### 왜 cloudfront만 문제인가

- **s3-website 모드**: S3 정적 웹사이트 호스팅이 `IndexDocument`를 설정하면([`src/commands/setup.ts:50`](../../../src/commands/setup.ts)) 폴더형 요청 `/foo`를 `/foo/`로 네이티브 302 리다이렉트한다. 이미 정상 동작.
- **cloudfront 모드**: 오리진이 비공개 S3(OAC)라 웹사이트 엔드포인트의 디렉터리 리다이렉트가 없다. 라우팅을 CloudFront Function이 전담하며, 현재 그 함수가 슬래시를 붙이지 않는다.

## 기대 동작

정적 호스트의 표준 디렉터리 인덱스 동작: 디렉터리 코드 URL `/<code>` 접속 시 엣지가 `/<code>/`로 **301 리다이렉트**한다. 그러면 브라우저 주소에 슬래시가 붙고 상대경로 자산이 항상 올바른 서브패스로 풀린다.

## 설계

### 변경 대상

- `infra/index-rewrite.js` — CloudFront Function (viewer-request)
- `test/index-rewrite.test.ts` — 순수 핸들러 로직 테스트

### 로직 (분기 순서 유지)

| # | 조건 | 동작 | 변경 |
|---|------|------|------|
| 1 | URI가 `/_`로 시작 | `403 Forbidden` | 유지 |
| 2 | URI가 `/`로 끝남 | `index.html` 부착 (내부 rewrite) | 유지 |
| 3 | 확장자 없음 + 슬래시 없음 | **`301 → uri + "/"` (쿼리스트링 보존)** | **변경** |
| 4 | 확장자 있는 파일 | 그대로 통과 | 유지 |

3번 분기가 기존의 내부 rewrite(`uri + "/index.html"`)에서 **301 리다이렉트**로 바뀐다. 리다이렉트 후 브라우저가 슬래시 URL로 재요청하면 2번 분기가 `index.html`을 서빙한다.

적용 범위는 **모든 확장자 없는 URI** — 최상위 코드(`/apple-game`)뿐 아니라 중첩 경로(`/team/q1/report`)도 동일하게 301로 슬래시를 붙인다. 동작이 균일하고 중첩 폴더의 상대경로 자산도 항상 올바르게 풀린다.

### 쿼리스트링 보존

CloudFront Function의 `event.request.querystring`은 `{ key: { value }, ... }` 형태의 맵이다. `multiValue`가 있는 키(반복 파라미터)까지 포함해 원본 쿼리 문자열을 재구성하여 `Location` 헤더에 이어 붙인다. 쿼리스트링이 비면 `?`를 붙이지 않는다.

```js
function handler(event) {
  var request = event.request;
  var uri = request.uri;

  if (uri.indexOf("/_") === 0) {
    return { statusCode: 403, statusDescription: "Forbidden" };
  }

  if (uri.endsWith("/")) {
    request.uri = uri + "index.html";
    return request;
  }

  var lastSegment = uri.substring(uri.lastIndexOf("/") + 1);
  if (lastSegment.indexOf(".") === -1) {
    var location = uri + "/" + buildQueryString(request.querystring);
    return {
      statusCode: 301,
      statusDescription: "Moved Permanently",
      headers: { location: { value: location } },
    };
  }

  return request;
}

// {k:{value}} 또는 {k:{multiValue:[{value}...]}} → "?k=v&k=v2" ("" if empty)
function buildQueryString(qs) {
  var parts = [];
  for (var key in qs) {
    var v = qs[key];
    if (v.multiValue) {
      for (var i = 0; i < v.multiValue.length; i++) {
        parts.push(key + "=" + v.multiValue[i].value);
      }
    } else {
      parts.push(v.value === "" ? key : key + "=" + v.value);
    }
  }
  return parts.length ? "?" + parts.join("&") : "";
}
```

### 동작 결과

| 접속 URL | 응답 | 최종 |
|---|---|---|
| `/apple-game` | 301 → `/apple-game/` | 슬래시 URL 재요청 → index.html 200, 상대경로 자산 정상 ✅ |
| `/apple-game/` | 200 index.html | 정상 ✅ |
| `/apple-game?level=3` | 301 → `/apple-game/?level=3` | 쿼리 보존 ✅ |
| `/team/q1/report` | 301 → `/team/q1/report/` | 중첩도 정상 ✅ |
| `/apple-game/assets/app.js` | 통과 | 200 ✅ |
| `/_meta/x.json` | 403 | 차단 ✅ |

## 테스트 계획 (TDD — 구현 전 작성)

`test/index-rewrite.test.ts`는 `vm`으로 함수 소스를 로드해 순수 핸들러를 검증한다. `reqEvent` 헬퍼에 `querystring`을 넣을 수 있도록 확장한다.

**변경(rewrite → redirect 기대값 교체):**
- `/x7Kq2a` → `statusCode` 301, `headers.location.value` = `/x7Kq2a/`
- `/team/q1/report` → 301, `location` = `/team/q1/report/`

**추가(쿼리스트링 보존):**
- `/x7Kq2a` + `querystring {a:{value:"1"}, b:{value:"2"}}` → `location` = `/x7Kq2a/?a=1&b=2`
- 쿼리 없음 → `location`에 `?` 없음 (`/x7Kq2a/`)
- 값 없는 플래그 파라미터 `{flag:{value:""}}` → `location` = `/x7Kq2a/?flag`
- 반복 파라미터 `multiValue` → `?k=v1&k=v2`

**회귀(유지 검증):**
- `/x7Kq2a/` → `uri` = `/x7Kq2a/index.html`
- `/team/q1/report/` → `uri` = `/team/q1/report/index.html`
- `/x7Kq2a/assets/app.js` → `uri` 그대로
- `/_meta/x7Kq2a.json` → 403
- `/_meta/team/q1/report.json` → 403

## 배포 주의사항

이 함수 수정은 코드 변경만으로 기존 배포된 CloudFront distribution에 반영되지 않는다. 사용자가 최신 hostdoc으로 **재-provision**(`terraform apply`) 해야 새 함수가 적용된다. 릴리스 노트/이슈에 이 점을 명시한다.

## 범위 밖 (YAGNI)

- **SPA 클라이언트 라우팅 폴백**: `/apple-game/level/3` 같은 존재하지 않는 경로를 index.html로 폴백하는 것은 별개 기능. 현재도(그리고 변경 후에도) 301→슬래시→index.html 미존재로 404가 되며, 이 이슈 범위가 아니다.
- **s3-website 모드**: 이미 정상이라 손대지 않는다.
- **앱/업로드 레벨 수정**: 근본 원인이 엣지라 대상 아님.
