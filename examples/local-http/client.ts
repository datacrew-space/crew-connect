// Modified from upstream OOMOL Connect for crew-connect. See NOTICE.md.
export function adminHeaders(headers: HeadersInit = {}): HeadersInit {
  const withOwner = new Headers(headers);
  // Administrator requests name the owner they act for. Records from before owners existed belong to local-admin.
  withOwner.set("x-oo-connector-owner", process.env.OOMOL_CONNECT_OWNER ?? "local-admin");
  return bearerHeaders(process.env.OOMOL_CONNECT_ADMIN_TOKEN, withOwner);
}

export function runtimeHeaders(headers: HeadersInit = {}): HeadersInit {
  return bearerHeaders(process.env.OOMOL_CONNECT_RUNTIME_TOKEN, headers);
}

function bearerHeaders(token: string | undefined, headers: HeadersInit): HeadersInit {
  if (!token) {
    return headers;
  }

  const authenticatedHeaders = new Headers(headers);
  authenticatedHeaders.set("authorization", `Bearer ${token}`);
  return authenticatedHeaders;
}

export async function fetchJson<T>(url: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(url, init);
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${init.method ?? "GET"} ${url} failed with HTTP ${response.status}: ${text}`);
  }

  return (text ? JSON.parse(text) : null) as T;
}
