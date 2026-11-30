// Sobe junto com o servidor: cria as tabelas antes do primeiro acesso e liga a
// rotina da fila do relatório por e-mail (novas tentativas a cada 5 minutos) e a
// da geração das usinas integradas (a cada 10 minutos).
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs" || !process.env.DATABASE_URL) return;
  const { ensureSchema } = await import("./lib/db");
  await ensureSchema().catch((err) => console.error("[rotina] banco indisponível", err instanceof Error ? err.message : err));
  const g = globalThis as { __filaEmail?: NodeJS.Timeout };
  if (!g.__filaEmail) {
    const { processarFila } = await import("./lib/envios");
    g.__filaEmail = setInterval(() => void processarFila(), 5 * 60_000);
    g.__filaEmail.unref?.();
  }
  // Geração das usinas integradas (Solis, Solarman, Solplanet): busca sozinha, sem
  // depender de alguém abrir a usina ou o app. Roda a cada 10 minutos e só chama a
  // plataforma para a usina com dado de mais de 30 minutos (sincronizarVencidas).
  const s = globalThis as { __sincGeracao?: NodeJS.Timeout; __sincRodando?: boolean };
  if (!s.__sincGeracao) {
    const { sincronizarVencidas } = await import("./lib/monitoramento");
    const { getSettings } = await import("./lib/settings");
    const rodar = async () => {
      if (s.__sincRodando) return;
      s.__sincRodando = true;
      try {
        await sincronizarVencidas((await getSettings()).inicioPeriodo);
      } catch (err) {
        console.error("[rotina] geração das usinas", err instanceof Error ? err.message : err);
      } finally {
        s.__sincRodando = false;
      }
    };
    setTimeout(() => void rodar(), 60_000).unref?.();
    s.__sincGeracao = setInterval(() => void rodar(), 10 * 60_000);
    s.__sincGeracao.unref?.();
  }
}
