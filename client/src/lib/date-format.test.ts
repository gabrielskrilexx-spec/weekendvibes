import { describe, expect, it } from "vitest";
import { addSaoPauloDays, formatEventDate, formatEventTime, formatSocialEventShareDescription, nextDateForWeekday, saoPauloDateKey } from "./date-format";

describe("date-format", () => {
  it("formata data e hora no fuso de São Paulo", () => {
    const value = "2026-12-15T02:30:00.000Z";
    expect(formatEventDate(value)).toBe("14/12/2026");
    expect(formatEventTime(value)).toBe("23:30");
    expect(saoPauloDateKey(new Date(value))).toBe("2026-12-14");
  });

  it("calcula dias civis sem depender do timezone do processo", () => {
    expect(addSaoPauloDays("2026-12-14", 1)).toBe("2026-12-15");
    expect(nextDateForWeekday("2026-12-14", 5)).toBe("2026-12-18");
  });

  it("produz descrição social objetiva sem texto operacional bruto", () => {
    expect(formatSocialEventShareDescription("2026-12-15T02:30:00.000Z", "Laroc Club", "Guarujá"))
      .toBe("Segunda-feira, 14/12 às 23h30 • Laroc Club (Guarujá) • Confira detalhes e ingressos no WeekendVibes.");
  });
});
