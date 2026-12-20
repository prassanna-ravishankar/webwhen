// Terraform owns the routes. Never proxy to either backend, even on a bad route.
export default {
  fetch(request) {
    const { hostname } = new URL(request.url);
    if (hostname !== "webwhen.ai" && hostname !== "api.webwhen.ai") {
      return new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });
    }

    const message = "Webwhen is undergoing maintenance. Please try again in a minute.\n";
    return new Response(request.method === "HEAD" ? null : message, {
      status: 503,
      headers: {
        "Cache-Control": "no-store",
        "Content-Type": "text/plain; charset=utf-8",
        "Retry-After": "60",
      },
    });
  },
};
