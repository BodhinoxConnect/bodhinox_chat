// The member image switch: AI_MEMBER_IMAGES_ENABLED=true on web. Also off while all AI is off (AI_ENABLED) or
// there is no file storage to keep a picture in, so nobody is offered, or pays for, a picture that cannot be saved.
import { storageConfigured } from '@/lib/storage/server';
import { aiDeploymentEnabled } from './gate';

export const aiMemberImagesEnabled = (): boolean =>
  process.env.AI_MEMBER_IMAGES_ENABLED === 'true' && aiDeploymentEnabled() && storageConfigured();
