import { redirect } from 'next/navigation';

// Instagram › Basics moved to the Automation section's Basic tab, opened on Instagram.
export default function InstagramBasicsPage() {
  redirect('/automation/basic?channel=instagram');
}
