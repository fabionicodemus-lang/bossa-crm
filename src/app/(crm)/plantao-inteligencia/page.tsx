import {PageTopbar} from '@/components/PageTopbar';
import {getCurrentContext} from '@/lib/auth';
import {PlantaoInsights} from '@/components/PlantaoInsights';
import {redirect} from 'next/navigation';
export default async function Page(){
  const ctx=await getCurrentContext();
  if(!ctx||ctx.role==='viewer')redirect('/hoje');
  return <><PageTopbar title="Inteligência do Plantão" subtitle="Parceiros, oportunidades e resultados"/>
    <div className="page-content"><PlantaoInsights/></div></>;
}
