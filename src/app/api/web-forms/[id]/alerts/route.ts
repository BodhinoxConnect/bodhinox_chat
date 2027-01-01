// GET, PUT /api/web-forms/<id>/alerts (backlog 186): see lib/whatsapp/forms/alerts-http. 404 while WEB_FORMS_ENABLED is off too.
import { webFormsEnabled } from '@/lib/web-forms/config';
import { formAlertRoutes } from '@/lib/whatsapp/forms/alerts-http';

export const { GET, PUT } = formAlertRoutes('web', webFormsEnabled);
