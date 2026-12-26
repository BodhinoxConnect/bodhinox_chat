// Every source of the custom charts, by the id the catalogue gives it.

import type { SourceId } from './catalogue';
import type { ExploreSource } from './source';
import { adsSource } from './ads';
import { aiSource } from './ai';
import { bookingsSource } from './bookings';
import { callsSource } from './calls';
import { campaignsSource } from './campaigns';
import { chatsSource } from './chats';
import { contactsSource } from './contacts';
import { dealsSource } from './deals';
import { flowsSource } from './flows';
import { salesSource } from './sales';
import { webchatSource } from './webchat';

export const EXPLORE_SOURCES: Record<SourceId, ExploreSource> = {
  chats: chatsSource,
  sales: salesSource,
  ads: adsSource,
  campaigns: campaignsSource,
  contacts: contactsSource,
  deals: dealsSource,
  calls: callsSource,
  bookings: bookingsSource,
  webchat: webchatSource,
  flows: flowsSource,
  ai: aiSource,
};
