import Link from 'next/link';
import { PageTopbar } from '@/components/PageTopbar';
import { WhatsAppBrokerInbox } from '@/components/WhatsAppBrokerInbox';
import { getCurrentContext } from '@/lib/auth';
import styles from '../mensagens-corretores/scrollFix.module.css';

export default async function AiPage() {
  const context = await getCurrentContext();

  return <>
    <PageTopbar
      title="Atendimento IA"
      subtitle="Acompanhe as conversas que estão sob responsabilidade da Nara e do Plantão"
      actions={context?.role === 'admin' ? <Link className="btn" href="/configuracoes/consumo-ia">Consumo de IA</Link> : undefined}
    />
    <div className={`page-content ${styles.scrollScope}`}>
      <WhatsAppBrokerInbox mode="ai" />
    </div>
  </>;
}
