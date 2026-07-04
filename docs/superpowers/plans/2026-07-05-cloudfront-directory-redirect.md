# cloudfront 디렉터리 인덱스 301 리다이렉트 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** cloudfront 모드에서 `/<code>`(슬래시 없음) 접속 시 `/<code>/`로 301 리다이렉트해, 상대경로 자산이 루트로 새어 흰 화면이 되는 버그(#44)를 없앤다.

**Architecture:** `infra/index-rewrite.js`(CloudFront Function, viewer-request)의 확장자-없음+슬래시-없음 분기를 내부 rewrite에서 301 리다이렉트로 전환한다. 쿼리스트링을 재구성해 `Location` 헤더에 보존한다. 순수 함수라 `vm` 샌드박스로 로드해 단위 테스트한다.

**Tech Stack:** CloudFront Functions (cloudfront-js-2.0, ES5 문법), Vitest, node `vm`.

## Global Constraints

- CloudFront Functions 런타임은 **ES5**만 지원 — `var`만 사용, `const`/`let`/화살표함수/템플릿리터럴/`for...of` 금지 (기존 `infra/index-rewrite.js` 스타일 준수).
- 분기 순서 불변: ①`/_*`→403 → ②트레일링 슬래시→index.html → ③확장자 없음→301 → ④파일 통과.
- CI는 AWS/Terraform 없이 build→typecheck→test만 실행 — 테스트는 함수 소스를 `vm`으로 로드하는 순수 로직 검증만.
- 테스트 러너: `npx vitest run test/index-rewrite.test.ts`.

---

### Task 1: `/<code>` → `/<code>/` 301 리다이렉트 (쿼리스트링 보존)

**Files:**
- Modify: `infra/index-rewrite.js` (확장자-없음 분기 + `buildQueryString` 헬퍼 추가)
- Test: `test/index-rewrite.test.ts` (rewrite 기대값 2건 교체 + 신규 케이스 추가)

**Interfaces:**
- Consumes: CloudFront Function 이벤트 `{ request: { uri, querystring, headers } }`. `querystring`은 `{ key: { value } }` 또는 반복 파라미터 시 `{ key: { multiValue: [{ value }, ...] } }`.
- Produces: `handler(event)` 반환값 —
  - `/_*`: `{ statusCode: 403, statusDescription: "Forbidden" }`
  - 트레일링 슬래시/파일: `request`(수정된 `uri`)
  - 확장자 없음+슬래시 없음: `{ statusCode: 301, statusDescription: "Moved Permanently", headers: { location: { value } } }`
  - 내부 헬퍼 `buildQueryString(qs) -> string` (`""` 또는 `"?..."`)

- [ ] **Step 1: 실패하는 테스트 작성**

`test/index-rewrite.test.ts`에서 `reqEvent` 헬퍼를 querystring 지원하도록 확장하고, 확장자-없음 케이스 2건을 redirect 기대값으로 교체 후 신규 케이스를 추가한다.

기존 헬퍼(파일 상단, 현재 16행):
```ts
const reqEvent = (uri: string) => ({ request: { uri, headers: {} } });
```
를 다음으로 교체:
```ts
const reqEvent = (uri: string, querystring: Record<string, unknown> = {}) => ({
  request: { uri, querystring, headers: {} },
});
```

기존 테스트 2건 교체 — 현재:
```ts
  it("appends /index.html for an extensionless URI", () => {
    const out = handler(reqEvent("/x7Kq2a"));
    expect(out.uri).toBe("/x7Kq2a/index.html");
  });
```
```ts
  it("appends /index.html for a nested extensionless URI", () => {
    const out = handler(reqEvent("/team/q1/report"));
    expect(out.uri).toBe("/team/q1/report/index.html");
  });
```
를 다음으로 교체:
```ts
  it("301-redirects an extensionless URI to add a trailing slash", () => {
    const out = handler(reqEvent("/x7Kq2a"));
    expect(out.statusCode).toBe(301);
    expect(out.statusDescription).toBe("Moved Permanently");
    expect(out.headers.location.value).toBe("/x7Kq2a/");
  });

  it("301-redirects a nested extensionless URI to add a trailing slash", () => {
    const out = handler(reqEvent("/team/q1/report"));
    expect(out.statusCode).toBe(301);
    expect(out.headers.location.value).toBe("/team/q1/report/");
  });
```

신규 케이스 추가(같은 describe 블록 안, 위 redirect 테스트들 뒤):
```ts
  it("preserves the query string in the redirect location", () => {
    const out = handler(
      reqEvent("/x7Kq2a", { a: { value: "1" }, b: { value: "2" } }),
    );
    expect(out.headers.location.value).toBe("/x7Kq2a/?a=1&b=2");
  });

  it("omits the '?' when there is no query string", () => {
    const out = handler(reqEvent("/x7Kq2a"));
    expect(out.headers.location.value).toBe("/x7Kq2a/");
  });

  it("keeps a valueless flag parameter without '='", () => {
    const out = handler(reqEvent("/x7Kq2a", { flag: { value: "" } }));
    expect(out.headers.location.value).toBe("/x7Kq2a/?flag");
  });

  it("expands a repeated (multiValue) parameter", () => {
    const out = handler(
      reqEvent("/x7Kq2a", { k: { multiValue: [{ value: "1" }, { value: "2" }] } }),
    );
    expect(out.headers.location.value).toBe("/x7Kq2a/?k=1&k=2");
  });
```

- [ ] **Step 2: 테스트 실행 → 실패 확인**

Run: `npx vitest run test/index-rewrite.test.ts`
Expected: FAIL — 교체된 케이스는 `out.uri`가 아닌 `out.statusCode`/`out.headers`를 기대하나 현재 핸들러는 `uri`를 rewrite해 `out.statusCode`가 `undefined`, `out.headers`가 `undefined`라 `location` 접근 시 실패. 신규 케이스도 동일하게 실패.

- [ ] **Step 3: 핸들러 구현**

`infra/index-rewrite.js` 전체를 다음으로 교체:
```js
// CloudFront Function (runtime: cloudfront-js-2.0), viewer-request.
// - Protect the private `_meta/` prefix: any "/_*" path returns 403.
// - Directory index: CloudFront's Default Root Object applies only to "/".
//   Trailing-slash URIs get "index.html" appended (internal rewrite).
//   Extensionless URIs without a trailing slash 301-redirect to add the
//   slash, so relative assets in index.html resolve under the subpath
//   instead of leaking to the domain root.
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
    return {
      statusCode: 301,
      statusDescription: "Moved Permanently",
      headers: { location: { value: uri + "/" + buildQueryString(request.querystring) } },
    };
  }

  return request;
}

// {k:{value}} or {k:{multiValue:[{value},...]}} -> "?k=v&k=v2" ("" if empty).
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

- [ ] **Step 4: 테스트 실행 → 통과 확인**

Run: `npx vitest run test/index-rewrite.test.ts`
Expected: PASS — 전체 케이스(교체 2 + 신규 4 + 회귀 유지: 트레일링 슬래시 2, 파일 통과 1, `_meta` 403 2) 통과.

- [ ] **Step 5: 커밋**

```bash
git add infra/index-rewrite.js test/index-rewrite.test.ts
git commit -m "fix: 301-redirect extensionless URIs to trailing slash (#44)

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

### Task 2: 전체 테스트·타입체크·빌드 회귀 확인

**Files:** (변경 없음 — 검증 전용)

- [ ] **Step 1: 전체 테스트**

Run: `npm test`
Expected: PASS — 기존 전체 스위트가 무회귀로 통과.

- [ ] **Step 2: 타입체크**

Run: `npm run typecheck`
Expected: 에러 없음.

- [ ] **Step 3: 빌드**

Run: `npm run build`
Expected: 에러 없이 `dist/` 생성. (`infra/`는 tsc 대상이 아니므로 함수 변경은 빌드에 영향 없지만, 테스트 파일 변경이 빌드/타입에 영향 없음을 확인.)

이 태스크는 코드 변경이 없으므로 별도 커밋 없음.
