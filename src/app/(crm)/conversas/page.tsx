import { PageTopbar } from "@/components/PageTopbar";
import Link from "next/link";
import { LeadDirectory } from "@/components/LeadDirectory";
import { getCurrentContext } from "@/lib/auth";
import { loadDirectory } from "@/lib/hoje-data";
export default async function ConversationsPage() {
  const context=(await getCurrentContext())!;
  const data = await loadDirectory(context, false);
  return (
    <>
      <PageTopbar
        title="Conversas"
        actions={context.role!=='viewer'?<Link href="/plantao-inteligencia" className="btn btn-secondary btn-sm">Inteligência do Plantão</Link>:null}
        subtitle="Atendimento humano, Nara e Plantão"
      />
      <div className="page-content">
        <LeadDirectory
          members={data.members}
          conversations
          leads={[...data.leads].sort((a, b) =>
            b.updated_at.localeCompare(a.updated_at),
          )}
        />
      </div>
    </>
  );
}
