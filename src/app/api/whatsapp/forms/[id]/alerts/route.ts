// GET, PUT /api/whatsapp/forms/[id]/alerts (backlog 186): see lib/whatsapp/forms/alerts-http.
import { formAlertRoutes } from '@/lib/whatsapp/forms/alerts-http';

export const { GET, PUT } = formAlertRoutes('whatsapp');
