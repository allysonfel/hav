// Cliente da API da Solplanet / AISWEI para conta Pro (empresa). Cada chamada é
// um GET em /pro/<método> com os parâmetros em ordem alfabética, assinado com
// HMAC-SHA256 (base64) do texto
// "GET\napplication/json\n\napplication/json; charset=UTF-8\n\nX-Ca-Key:<appKey>\n<caminho?parâmetros>"
// usando o App Secret. O token da conta Pro vai nos parâmetros; cada usina tem a
// própria API key (apikey), que é o identificador dela no sistema.
// Formato conferido no manual oficial "Aiswei API-EU Business User" (seções 3.1 e
// 3.3): lista com order/pageNum/pageSize, sucesso em status 200, unidade em
// "dataunit". Cada região tem endereço próprio (seção 4.1): a chave de uma
// região dá "Invalid AppKey" no endereço de outra. Estação Internacional =
// ap-southeast-1-api-genergal.aisweicloud.com (manual "Aiswei api-Business-singapore",
// conferido com a chave real em 2026-11-30: "time" vem "AAAA-MM-DD", dataunit "MWh").
import "server-only";
import { createHmac } from "crypto";
import { ErroIntegracao, paraWh, urlDe, type Credenciais } from "./credenciais";

const ACCEPT = "application/json";
const TIPO = "application/json; charset=UTF-8";

export function caminhoAssinado(metodo: string, params: Record<string, string>) {
  const q = Object.entries(params).map(([k, v]) => `${k}=${v}`).sort().join("&");
  return `/pro/${metodo}${q ? `?${q}` : ""}`;
}

export function assinarSolplanet(caminho: string, appKey: string, appSecret: string) {
  const texto = `GET\n${ACCEPT}\n\n${TIPO}\n\nX-Ca-Key:${appKey}\n${caminho}`;
  return createHmac("sha256", appSecret).update(texto, "utf8").digest("base64");
}

async function chamar(c: Credenciais, metodo: string, params: Record<string, string>): Promise<unknown> {
  const appKey = c.appKey?.trim(), appSecret = c.appSecret?.trim();
  if (!appKey || !appSecret || !c.token?.trim()) throw new ErroIntegracao("Integração com a Solplanet não configurada.");
  const caminho = caminhoAssinado(metodo, { ...params, token: encodeURIComponent(c.token.trim()) });
  let r: Response;
  try {
    r = await fetch(urlDe("solplanet", c) + caminho, {
      headers: { "User-Agent": "app 1.0", "Content-Type": TIPO, Accept: ACCEPT, "X-Ca-Signature-Headers": "X-Ca-Key", "X-Ca-Key": appKey, "X-Ca-Signature": assinarSolplanet(caminho, appKey, appSecret) },
      signal: AbortSignal.timeout(15_000),
      cache: "no-store",
    });
  } catch {
    throw new ErroIntegracao("A Solplanet não respondeu. Tentamos de novo mais tarde.");
  }
  // Erros do portão da API (antes de chegar na Solplanet) vêm no cabeçalho X-Ca-Error-Message.
  const erroPortao = r.headers.get("x-ca-error-message") ?? "";
  if (/invalid appkey/i.test(erroPortao))
    throw new ErroIntegracao("A Solplanet não reconheceu a App Key neste endereço da API. A chave é de outra região: confira o Endereço da API com o suporte.");
  if (r.status === 401 || r.status === 403) throw new ErroIntegracao("A Solplanet recusou a chave de acesso (confira App Key, App Secret e token).");
  const j = (await r.json().catch(() => null)) as { status?: unknown; info?: unknown; success?: boolean; errorCode?: unknown; errorMsg?: unknown; data?: unknown } | null;
  if (!r.ok || !j) throw new ErroIntegracao(`A Solplanet respondeu com erro ${r.status}${erroPortao ? ` (${erroPortao.slice(0, 80)})` : ""}.`);
  const motivo = String(j.info ?? j.errorMsg ?? "").slice(0, 120);
  if ((j.status !== undefined && Number(j.status) !== 200) || j.success === false || (j.errorCode !== undefined && String(j.errorCode) !== "0"))
    throw new ErroIntegracao(`A Solplanet recusou o pedido${j.status !== undefined ? ` (código ${String(j.status)})` : ""}${motivo ? `: ${motivo}` : ""}.`);
  return j.data;
}

const lista = (d: unknown): Record<string, unknown>[] => {
  if (Array.isArray(d)) return d as Record<string, unknown>[];
  const o = (d ?? {}) as Record<string, unknown>;
  for (const k of ["list", "records", "rows", "result", "data"]) if (Array.isArray(o[k])) return o[k] as Record<string, unknown>[];
  return [];
};

export async function usinasSolplanet(c: Credenciais): Promise<{ id: string; nome: string }[]> {
  const saida: { id: string; nome: string }[] = [];
  for (let pagina = 1; pagina <= 10; pagina++) {
    // order 1 = por data de criação (ordem estável entre as páginas)
    const d = await chamar(c, "getPlanListPro", { order: "1", pageNum: String(pagina), pageSize: "100" });
    const recs = lista(d);
    for (const r of recs) {
      const id = String(r.apikey ?? r.apiKey ?? r.psno ?? "").trim();
      if (id) saida.push({ id: id.slice(0, 80), nome: String(r.name ?? r.plantName ?? r.plant_name ?? r.stationName ?? id).slice(0, 80) });
    }
    const total = Number((d as { totalPages?: unknown } | null)?.totalPages);
    if (recs.length < 100 || (Number.isFinite(total) && pagina >= total)) break;
  }
  return saida;
}

// Geração de cada dia de um mês ("AAAA-MM") de uma usina (pela API key dela).
export async function geracaoDoMesSolplanet(c: Credenciais, apikey: string, mes: string): Promise<{ dia: string; wh: number }[]> {
  const d = await chamar(c, "getPlantOutputPro", { apikey: encodeURIComponent(apikey), period: "bymonth", date: mes });
  return lerMes(d, mes);
}

// Formato do manual: { result: [{ no, time, value }], dataunit: "KWh" }. Também aceita
// os outros formatos vistos nas APIs da AISWEI (lista de {date|x, valor|y} ou um par
// de listas x/y). O dia vem em "time" (data ou número do dia) ou, se não, em "no".
export function lerMes(d: unknown, mes: string): { dia: string; wh: number }[] {
  const o = (d ?? {}) as Record<string, unknown>;
  const unidade = o.dataunit ?? o.unit ?? o.y_unit ?? o.unitY ?? "kWh";
  const pares: [unknown, unknown][] = Array.isArray(o.x) && Array.isArray(o.y)
    ? (o.x as unknown[]).map((x, i) => [x, (o.y as unknown[])[i]])
    : lista(d).map((r) => [[r.date ?? r.time ?? r.x ?? r.day, r.no], r.value ?? r.energy ?? r.y ?? r.eday]);
  const saida: { dia: string; wh: number }[] = [];
  for (const [x, v] of pares) {
    const candidatos = (Array.isArray(x) ? x : [x]).map((c) => String(c ?? "").trim());
    let dia = "";
    for (const t of candidatos) {
      dia = /^\d{4}-\d{2}-\d{2}/.test(t) ? t.slice(0, 10) : /^\d{1,2}$/.test(t) ? `${mes}-${t.padStart(2, "0")}` : "";
      if (dia) break;
    }
    const wh = paraWh(v, unidade);
    if (dia.startsWith(mes) && wh !== null) saida.push({ dia, wh });
  }
  return saida;
}
