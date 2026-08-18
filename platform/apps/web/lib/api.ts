const API = process.env.NEXT_PUBLIC_API_URL || "http://127.0.0.1:4000";

export function getToken(): string | null {
  return typeof window !== "undefined" ? localStorage.getItem("cagis_token") : null;
}
export function setToken(t: string) {
  localStorage.setItem("cagis_token", t);
}
export function clearToken() {
  localStorage.removeItem("cagis_token");
}

export async function api(path: string, opts: RequestInit = {}): Promise<Response> {
  const token = getToken();
  return fetch(`${API}${path}`, {
    ...opts,
    headers: {
      "content-type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(opts.headers || {}),
    },
  });
}

// Convenience: parse JSON or throw a readable Error (message from the API).
export async function apiJson<T = any>(path: string, opts: RequestInit = {}): Promise<T> {
  const res = await api(path, opts);
  if (!res.ok) {
    let msg = `Request failed (${res.status})`;
    try {
      const b = await res.json();
      msg = Array.isArray(b?.message) ? b.message.join(", ") : b?.message || msg;
    } catch {}
    throw new Error(msg);
  }
  if (res.status === 204) return undefined as T;
  return res.json();
}
