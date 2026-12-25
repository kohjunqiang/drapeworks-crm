import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { formatSgdCents } from "@/lib/money";
import { TeamPipeline } from "./team-pipeline";

describe("TeamPipeline", () => {
  it("renders the team labels, amounts and same-everywhere caption", () => {
    const values = { preAppointmentCents: 123_456, postAppointmentCents: 78_900, totalCents: 202_356 };
    const html = renderToStaticMarkup(<TeamPipeline values={values}/>);

    expect(html).toContain('aria-label="Team pipeline"');
    expect(html).toContain("Team pre-appointment");
    expect(html).toContain("Team post-appointment");
    expect(html).toContain("Team total pipeline");
    expect(html).toContain(formatSgdCents(values.preAppointmentCents));
    expect(html).toContain(formatSgdCents(values.postAppointmentCents));
    expect(html).toContain(formatSgdCents(values.totalCents));
    expect(html).toContain("S$1,234.56");
    expect(html).toContain("S$789.00");
    expect(html).toContain("S$2,023.56");
    expect(html).toContain("All active leads now · same on every tab, filter and month");
    expect(html).toContain('title="Active leads that have not attended an appointment yet"');
  });
});
