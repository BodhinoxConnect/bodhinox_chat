// A CRM that is named but not built yet (v2.1-e, f and g replace these). It is never available, also when its switch is on.
import { CRM_PROVIDER_AUTH, type CrmProvider } from './providers';
import { CrmError, type CrmAdapter } from './types';

export function stubAdapter(provider: CrmProvider): CrmAdapter {
  const refuse = async (): Promise<never> => { throw new CrmError('rejected', 'not_available'); };
  return {
    provider,
    auth: CRM_PROVIDER_AUTH[provider],
    usesPkce: false,
    status: () => ({ enabled: false, reason: 'not_configured' }),
    stateSecret: () => { throw new CrmError('rejected', 'not_available'); },
    hostAllowed: () => false,
    coreFields: { first_name: '', last_name: '', phone: '', email: '', company: '', city: '' },
    listFields: refuse, findByPhone: refuse, findByEmail: refuse, createRecord: refuse, getRecord: refuse, addNote: refuse, logCall: refuse, updateRecord: refuse,
    recordUrl: () => null,
  };
}
