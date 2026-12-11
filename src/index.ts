export default {
  async fetch(request): Promise<Response> {
    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET,HEAD,OPTIONS",
      "Access-Control-Max-Age": "86400",
    };

    const ALLOWED_FRONTEND_ORIGINS = new Set(["https://sitcon.org"]);

    const ALLOWED_TARGET_ORIGINS = new Set([
      "https://anchor.fm",
      "https://feeds.soundon.fm",
    ]);

    // 上游轉址最多跟隨的次數；官網用到的 feed 目前都不會轉址，留一點餘裕即可。
    const MAX_REDIRECTS = 5;
    const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

    function isAllowedTarget(url: URL): boolean {
      return ALLOWED_TARGET_ORIGINS.has(url.origin);
    }

    async function handleRequest(request: Request): Promise<Response> {
      const origin = request.headers.get("Origin");
      if (!origin || !ALLOWED_FRONTEND_ORIGINS.has(origin)) {
        return new Response("Forbidden: Origin not allowed or missing", {
          status: 403,
        });
      }

      const url = new URL(request.url);
      const apiUrl = url.searchParams.get("url");

      if (!apiUrl) {
        return new Response("Missing 'url' parameter", { status: 400 });
      }

      let targetUrl: URL;
      try {
        targetUrl = new URL(apiUrl);
      } catch (e) {
        return new Response("Invalid target URL", { status: 400 });
      }
      if (!isAllowedTarget(targetUrl)) {
        return new Response("Forbidden: Target URL origin not allowed", {
          status: 403,
        });
      }

      // Create a clean set of headers for the outgoing request
      const filteredRequestHeaders = new Headers();
      const allowedRequestHeaders = [
        "accept",
        "accept-language",
        "content-type",
        "user-agent",
      ];

      for (const header of allowedRequestHeaders) {
        const value = request.headers.get(header);
        if (value) {
          filteredRequestHeaders.set(header, value);
        }
      }

      // 手動處理轉址：若交給 fetch 自動跟隨（redirect: "follow"），白名單只會
      // 檢查第一個網址，白名單內的網站一旦轉址到外部，就能被拿來代理任意網站。
      // 因此每一次轉址都重新解析目標並比對白名單，超過 MAX_REDIRECTS 次就中止。
      let currentUrl = targetUrl;
      let redirectCount = 0;
      let response: Response;
      while (true) {
        const headers = new Headers(filteredRequestHeaders);
        // Make the API server think that this request is not cross-site.
        headers.set("Origin", currentUrl.origin);
        response = await fetch(currentUrl.toString(), {
          method: request.method,
          headers,
          redirect: "manual",
        });

        const location = response.headers.get("Location");
        if (!REDIRECT_STATUSES.has(response.status) || location === null) {
          break;
        }

        // 中途的轉址回應用不到，釋放連線
        await response.body?.cancel();

        if (redirectCount >= MAX_REDIRECTS) {
          return new Response("Bad Gateway: Too many redirects", {
            status: 502,
          });
        }
        redirectCount++;

        let nextUrl: URL;
        try {
          // Location 可能是相對路徑，以目前網址為基準解析
          nextUrl = new URL(location, currentUrl);
        } catch (e) {
          return new Response("Bad Gateway: Invalid redirect location", {
            status: 502,
          });
        }
        if (!isAllowedTarget(nextUrl)) {
          return new Response("Forbidden: Redirect target origin not allowed", {
            status: 403,
          });
        }
        currentUrl = nextUrl;
      }

      // Recreate the response so you can modify the headers

      const filteredResponseHeaders = new Headers();
      const allowedResponseHeaders = [
        "cache-control",
        "content-encoding",
        "content-type",
        "date",
        "expires",
        "last-modified",
        "pragma",
      ];

      for (const header of allowedResponseHeaders) {
        const value = response.headers.get(header);
        if (value) {
          filteredResponseHeaders.set(header, value);
        }
      }

      response = new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers: filteredResponseHeaders,
      });

      // Set CORS headers
      response.headers.set("Access-Control-Allow-Origin", origin);

      // Append to/Add Vary header so browser will cache response correctly
      response.headers.append("Vary", "Origin");

      return response;
    }

    async function handleOptions(request: Request): Promise<Response> {
      const origin = request.headers.get("Origin");
      if (!origin || !ALLOWED_FRONTEND_ORIGINS.has(origin)) {
        return new Response("Forbidden: Origin not allowed or missing", {
          status: 403,
        });
      }

      if (
        origin !== null &&
        request.headers.get("Access-Control-Request-Method") !== null &&
        request.headers.get("Access-Control-Request-Headers") !== null
      ) {
        // Handle CORS preflight requests.
        return new Response(null, {
          headers: {
            ...corsHeaders,
            "Access-Control-Allow-Origin": origin,
            "Access-Control-Allow-Headers": request.headers.get(
              "Access-Control-Request-Headers",
            )!,
          },
        });
      } else {
        // Handle standard OPTIONS request.
        return new Response(null, {
          headers: {
            Allow: "GET, HEAD, OPTIONS",
          },
        });
      }
    }

    if (request.method === "OPTIONS") {
      // Handle CORS preflight requests
      return handleOptions(request);
    } else if (request.method === "GET" || request.method === "HEAD") {
      // Handle requests to the API server
      return handleRequest(request);
    } else {
      return new Response(null, {
        status: 405,
        statusText: "Method Not Allowed",
        headers: { Allow: "GET, HEAD, OPTIONS" },
      });
    }
  },
} satisfies ExportedHandler;
