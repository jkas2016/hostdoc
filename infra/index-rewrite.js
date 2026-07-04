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
