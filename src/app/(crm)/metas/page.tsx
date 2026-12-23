import { PageTopbar } from '@/components/PageTopbar';
import { SalesBoard } from '@/components/SalesBoard';
import { requireCommercial } from '@/lib/auth';

export default async function SalesPage({searchParams}:{searchParams:Promise<{proposta?:string}>}) {
  const ctx=await requireCommercial();
  const {proposta}=await searchParams;
  return <>
    <PageTopbar title="Metas comerciais" subtitle="Propostas dos compradores, decisões e vendas por empreendimento"/>
    <div className="page-content"><SalesBoard admin={ctx.role==='admin'} initial={proposta}/></div>
  </>;
}
