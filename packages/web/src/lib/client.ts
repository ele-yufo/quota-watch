export async function query<T>(url: string, init: RequestInit = {}, timeout = 15000): Promise<T> {
  const timer = AbortSignal.timeout(timeout);
  const signal =
    init.signal && typeof AbortSignal.any === "function"
      ? AbortSignal.any([init.signal, timer])
      : timer;
  const res = await fetch(url, { cache: "no-store", ...init, signal });
  if (res.status === 401) {
    window.location.replace("/login");
    throw new Error("请重新登录");
  }
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    const detail =
      url.startsWith("/api/providers") && [400, 404, 409].includes(res.status) ? body?.error : null;
    throw new Error(detail || "请求失败（" + res.status + "）");
  }
  return res.json() as Promise<T>;
}
export function failure(e: unknown) {
  if (e instanceof DOMException && e.name === "TimeoutError") return "请求超时，请重试";
  return e instanceof Error && !(e instanceof TypeError) ? e.message : "网络异常，请重试";
}
