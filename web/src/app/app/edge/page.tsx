import Link from "next/link";
import HedgePage from "../hedge/page";
import { publishedResolution, thresholdMarkets } from "@/lib/server/data";

export const dynamic = "force-dynamic";

export default async function EdgePage() {
  const questions = await thresholdMarkets();
  const outcomes = await Promise.all(questions.map((question) => publishedResolution(question.id)));
  const ordered = questions.map((question, index) => ({ question, outcome: outcomes[index] }))
    .sort((a, b) => Number(Boolean(a.outcome)) - Number(Boolean(b.outcome)));

  return <div className="edge-page">
    <section className="page edge-intro">
      <span className="eyebrow">EDGE · DEVNET</span>
      <h1>Questions and protection, built on the street index.</h1>
      <p>Examine a published threshold question or size a hedge for a future payment. Each route shows its own risks before you trade.</p>
      {ordered.length > 0 && <div className="edge-question-grid">
        {ordered.map(({ question, outcome }) => {
          const closed = Date.now() >= new Date(question.closesAt).getTime();
          return <article className="edge-question" key={question.id}>
            <div className="edge-question-top"><span className="eyebrow">THRESHOLD QUESTION</span><span>{outcome ? `RESOLVED · ${outcome.outcome.toUpperCase()}` : closed ? "CLOSED · AWAITING RESOLUTION" : "OPEN"}</span></div>
            <h2>{question.question}</h2>
            <p>Decided from recorded street-index measurements. Opening a leveraged position does not buy a yes/no payout.</p>
            <div className="edge-question-actions"><Link className="btn btn-ghost" href={`/app/threshold/${question.id}`}>Explore question ↗</Link><Link href={`/proof/${question.id}`}>Resolution method and evidence ↗</Link></div>
          </article>;
        })}
      </div>}
    </section>
    <div className="edge-divider" />
    <HedgePage embedded />
  </div>;
}
