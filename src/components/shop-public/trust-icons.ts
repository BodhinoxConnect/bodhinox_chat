import { BadgeCheck, Banknote, Headset, Leaf, RotateCcw, ShieldCheck, Star, Truck, type LucideIcon } from 'lucide-react';
import type { TrustIcon } from '@/lib/commerce/shop-sections';

/** The fixed icons of trust badges, buy notes and questions. */
export const TRUST_ICON: Record<TrustIcon, LucideIcon> = {
  truck: Truck, shield: ShieldCheck, returns: RotateCcw, cash: Banknote, leaf: Leaf, star: Star, support: Headset, badge: BadgeCheck,
};
