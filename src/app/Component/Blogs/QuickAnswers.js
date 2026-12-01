// Server component: a "Quick answers" block with FAQPage schema, shown under
// the blog posts that Google already shows for long, question-style searches.
import { QUICK_ANSWERS } from "./quickAnswersData";

export default function QuickAnswers({ slug }) {
  const items = QUICK_ANSWERS[slug];
  if (!items?.length) return null;

  const schema = {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: items.map((it) => ({
      "@type": "Question",
      name: it.q,
      acceptedAnswer: { "@type": "Answer", text: it.a },
    })),
  };

  return (
    <section className="container py-5 border-top" aria-labelledby="quick-answers">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(schema) }}
      />
      <div className="row justify-content-center">
        <div className="col-lg-9">
          <h2 id="quick-answers" className="h4 mb-4">
            Quick answers
          </h2>
          {items.map((it) => (
            <div key={it.q} className="mb-4">
              <h3 className="h6 fw-bold mb-2">{it.q}</h3>
              <p className="text-muted mb-0">{it.a}</p>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
