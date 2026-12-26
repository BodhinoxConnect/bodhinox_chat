import { describe, expect, it } from 'vitest';
import { callerOptsOut } from './opt-out';

const missed = (texts: string[]) => texts.filter((text) => !callerOptsOut(text));
const taken = (texts: string[]) => texts.filter(callerOptsOut);

describe('a clear wish for no more calls', () => {
  it('English', () => {
    expect(missed([
      'Stop calling me', 'Please stop calling me.', 'I am not interested, stop calling me!', 'STOP CALLING ME AGAIN', 'Stop calling this number.', 'Can you please stop calling us?', 'You should stop calling me',
      "Don't call me again.", 'Don\u2019t ever call me again', 'Do not call me anymore, please', 'Never call me again', 'never ever call us', 'Please, never contact me again.', "Don't you ever call me again",
      'Remove my number', 'Please remove my number from your list.', 'Take my number off your list', 'Delete my phone number from your database and stop calling me', 'Take me off your calling list',
      'Put me on your do-not-call list', 'Please add my number to the do not call list', "I don't want any more calls from you", 'I do not want to receive these calls.', 'No more calls, please.',
      "I don't want you to call me again", 'I told you, stop calling me', "I already told you. Don't call me again.", 'I told you a hundred times stop calling me', 'Tell your team to stop calling me', 'I want you to remove my number',
      'From now on never call me again', 'Stop calling me from now on', 'Now stop calling me', 'My wife is sick, stop calling me', 'I do not need a loan, stop calling me', 'Hello? Stop calling me. Bye.',
      'I will never call you again, stop calling me',
    ])).toEqual([]);
  });
  it('Hinglish', () => {
    expect(missed([
      'Mujhe dobara call mat karna', 'dobara mujhe call mat karo please', 'aage se phone mat kijiye', 'Aaj ke baad call mat karna', 'kabhi call mat karna', 'call mat karna dobara', 'mujhe call karna band karo',
      'Phone karna band kar dijiye, bhai', 'mera number hata do', 'Mera number apni list se delete kar do', 'mujhe aapke calls nahi chahiye', 'maine aapko bola tha dobara call mat karna', 'Loan nahi chahiye, dobara call mat karna sir',
    ])).toEqual([]);
  });
  it('Hindi, in more than one spelling', () => {
    expect(missed([
      'मुझे दोबारा कॉल मत करना', 'दोबारा मुझे फ़ोन मत कीजिए।', 'दोबारा मुझे फोन मत कीजिए', 'आज के बाद कॉल मत करना', 'आगे से कॉल न करें', 'कॉल करना बंद करो', 'मुझे फ़ोन करना बन्द कर दीजिए, प्लीज़', 'मेरा नंबर हटा दो',
      'मेरा नम्बर अपनी लिस्ट से हटा दीजिए', 'मुझे आपके कॉल नहीं चाहिए', 'मैंने आपको कहा था, दोबारा कॉल मत करना', 'स्टॉप कॉलिंग मी',
    ])).toEqual([]);
  });
  it('Telugu', () => {
    expect(missed([
      'నాకు మళ్ళీ కాల్ చేయకండి', 'మళ్లీ నాకు ఫోన్ చేయొద్దు', 'ఇక కాల్ చేయవద్దు.', 'ఇంకెప్పుడూ ఫోన్ చెయ్యకండి అండి', 'కాల్ చేయడం ఆపండి', 'నాకు కాల్స్ చేయడం మానేయండి', 'నా నంబర్ తీసేయండి', 'నా నెంబర్ మీ లిస్ట్ నుంచి తొలగించండి',
      'మీ కాల్స్ నాకు వద్దు', 'మళ్ళీ కాల్ చేయకండి అని మీకు చెప్పాను', 'అయితే మళ్ళీ కాల్ చేయకండి',
    ])).toEqual([]);
  });
});

describe('a wish that looks like none', () => {
  it('asked politely, with a tag, or without a comma', () => {
    expect(missed([
      'Can you please stop calling us?', 'Could you remove my number?', 'Stop calling me, okay?', 'Remove my number, please?', 'Never call me, always message me', "I'm not interested don't call me again", 'I am not interested stop calling me',
      'Do not call me again sir', "Don't call me again, sir.", 'डोंट कॉल मी अगेन', "Stop calling me. I don't want you to keep my number.", 'No wait, stop calling me', "Stop calling me. No wait. Yes, don't call me again.", "Stop calling me, don't use my number again",
    ])).toEqual([]);
  });
  it('Hindi and Telugu, with the caller as the one not to be called', () => {
    expect(missed([
      'mere ko dobara call mat karna', 'is number ko dobara call mat karna', 'mere number ko dobara call mat karna', 'मेरे को दोबारा कॉल मत करना', 'मेरे नंबर को दोबारा कॉल मत करना', 'मुझे कॉल करना बंद करो', 'నా నంబర్ కి మళ్ళీ కాల్ చేయకండి', 'మాకు మళ్ళీ కాల్ చేయకండి',
      'apni team ko bolo dobara call mat karna', 'iske baad dobara call mat karna', 'maine is se pehle bhi bola tha, dobara call mat karna', 'dobara call mat karna bhai', 'మీ టీమ్ కి చెప్పండి, నాకు మళ్ళీ కాల్ చేయకండి',
    ])).toEqual([]);
  });
});

describe('what is no wish for good', () => {
  it('not on that day or at that hour', () => {
    expect(taken([
      '10 baje se pehle dobara call mat karna', '10 baje se pehle, dobara call mat karna', '10 बजे से पहले दोबारा कॉल मत करना', '१० बजे से पहले दोबारा कॉल मत करना', 'रविवार को दोबारा कॉल मत करना', 'lunch ke baad dobara call mat karna', 'us time dobara call mat karna',
      '10 గంటల ముందు మళ్ళీ కాల్ చేయకండి', '౧౦ గంటల ముందు మళ్ళీ కాల్ చేయకండి', 'ఆదివారం మళ్ళీ కాల్ చేయకండి', 'ఆ సమయంలో మళ్ళీ కాల్ చేయకండి', '10 గంటల లోపు మళ్ళీ కాల్ చేయకండి', "Before ten, don't call me again",
      // Said beside the wish, it may be a reason for now only.
      "Please stop calling me, I'm busy",
    ])).toEqual([]);
  });
  it('no day of the week, in four forms', () => {
    const days = {
      "On DAYs, don't call me again": ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'],
      'DAY dobara call mat karna': ['raviwar', 'ravivar', 'itwar', 'somwar', 'somvaar', 'mangalwar', 'budhwar', 'guruwar', 'shukrawar', 'shukravar', 'shaniwar', 'shanivar'],
      'DAY दोबारा कॉल मत करना': ['रविवार', 'इतवार', 'सोमवार', 'मंगलवार', 'बुधवार', 'गुरुवार', 'शुक्रवार', 'शनिवार'],
      'DAY మళ్ళీ కాల్ చేయకండి': ['ఆదివారం', 'సోమవారం', 'మంగళవారం', 'బుధవారం', 'గురువారం', 'శుక్రవారం', 'శనివారం'],
    };
    expect(taken(Object.entries(days).flatMap(([text, names]) => names.map((name) => text.replace('DAY', name))))).toEqual([]);
  });
  it('not to somebody else', () => {
    expect(taken([
      'usko dobara call mat karna', 'usse dobara call mat karna', 'mere bhai ko dobara call mat karna', 'mere bhai ko aap kabhi bhi dobara call mat karna', 'mere bhai ke number par dobara call mat karna', 'dobara call mat karna bhai ko', 'मेरी पत्नी को कॉल करना बंद करो', 'उसे दोबारा कॉल मत करना',
      'నా భార్యకి మళ్ళీ కాల్ చేయకండి', 'నా భార్య కి మళ్ళీ కాల్ చేయకండి', 'నా భార్య నంబర్ కి మళ్ళీ కాల్ చేయకండి', 'Driver ko bolo dobara call mat karna', 'Driver ko bolo. Dobara call mat karna', 'ड्राइवर को बोलो दोबारा कॉल मत करना', 'డ్రైవర్ కి చెప్పండి మళ్ళీ కాల్ చేయకండి',
    ])).toEqual([]);
  });
  it('a question, or taken back in the same turn', () => {
    expect(taken([
      'Remove my number? No, keep it', "Never call me again? No no, I didn't say that", 'Stop calling me?', 'You want to stop calling me?', 'You want to stop calling me', "Don't call me again. No wait, please do call me.", 'Remove my number. No, keep it.', "Stop calling me, no wait, I'm joking",
      'mera number hata do?', 'dobara call mat karna? nahi nahi', 'mera number hata do. nahi, rehne do', 'दोबारा कॉल मत करना?', 'మళ్ళీ కాల్ చేయకండి?',
    ])).toEqual([]);
  });
  it('another number in its place', () => {
    expect(taken(['Delete my number, I have a new one', "Remove my number, use my wife's number", 'mera number hata do, meri wife ka number daal do', 'mera number hata do, number badal gaya hai'])).toEqual([]);
  });
  it('not now, or another time', () => {
    expect(taken([
      "Don't call me now", "Don't call me", 'Please do not call me now, I am driving', 'Call me tomorrow', "Don't call me again today", "Don't call me again, call me tomorrow", 'Stop calling me now', 'Stop calling me at night', 'Stop calling me, I am in a meeting',
      "Don't call me again before five", "I don't want calls on Sunday", 'No more calls today', "Don't call me again and again", "Don't call me again, I will call you", "Don't call. I'll call you back later",
      'Abhi call mat karo', 'abhi dobara call mat karna', 'kal call karna', 'aaj call mat karo', 'call mat karo', 'dobara call mat karna, main khud call kar lunga', 'अभी कॉल मत करो', 'मुझे कल कॉल करना', 'आज दोबारा कॉल मत करना', 'दोबारा कॉल मत करना, मैं कॉल कर लूंगा',
      'ఇప్పుడు కాల్ చేయకండి', 'రేపు కాల్ చేయండి', 'కాల్ చేయకండి', 'మళ్ళీ మళ్ళీ కాల్ చేయకండి', 'మళ్ళీ కాల్ చేయకండి, నేనే ఫోన్ చేస్తాను',
    ])).toEqual([]);
  });
  it('somebody else\'s words, or calls of somebody else', () => {
    expect(taken([
      'He said stop calling me', 'My wife told him, stop calling me', 'She said: "Stop calling me."', '"Stop calling me," he said.', '"Stop calling me!" she shouted.', 'I told him to stop calling me', 'I told my bank don\'t call me again', 'He told me. Stop calling me.',
      'They said remove my number', 'The bank never call me again', 'I want them to stop calling me', 'When will Airtel stop calling me?', 'Can you make him stop calling me', 'Stop calling my wife', 'Stop calling me sir',
      'usne bola dobara call mat karna', 'maine usko bola dobara call mat karna', 'biwi ne kaha dobara call mat karna', 'dobara call mat karna, usne bola', 'उसने कहा दोबारा कॉल मत करना', 'पत्नी ने कहा कि दोबारा कॉल मत करना', 'मैंने उसको बोला दोबारा कॉल मत करना',
      'మళ్ళీ కాల్ చేయకండి అని అతను చెప్పాడు', 'మళ్ళీ కాల్ చేయకండి అని చెప్పాడు', 'నా నంబర్ తీసేయండి అని ఆమె అంది',
    ])).toEqual([]);
  });
  it('a question, a condition, the opposite, or another number', () => {
    expect(taken([
      "Why don't you call me anymore?", 'You never call me anymore', 'Why did you stop calling me?', "Don't stop calling me", "I don't want you to stop calling me", "If my order is late, don't call me again", "Don't call me again unless it is ready", 'Do you have a do not call list?',
      'You never call me back', 'How do I remove my number?', 'Remove my number from the order', 'Remove my number and add my new number', 'I never said stop calling me', 'main dobara call nahi karna chahta', 'agar ready nahi hai toh dobara call mat karna',
      'mujhe koi phone nahi chahiye', 'mera number change kar do', 'अगर तैयार नहीं है तो दोबारा कॉल मत करना', 'मुझे फ़ोन नहीं चाहिए', 'రాకపోతే మళ్ళీ కాల్ చేయకండి', 'నా కొత్త నంబర్ రాసుకోండి, నా నంబర్ తీసేయండి', '', '...', '112',
    ])).toEqual([]);
  });
});

it('grows with the length of a text and no faster', () => {
  const time = (part: string, length: number) => {
    const text = part.repeat(Math.ceil(length / part.length)), start = performance.now();
    callerOptsOut(text);
    return performance.now() - start;
  };
  for (const part of ['stop calling me? ', 'stop calling me no wait ', 'use my ', 'mere bhai ko ', 'mere bhai ko kabhi bhi dobara call mat karna ', 'నా భార్యకి ', 'కి', 'stop calling me at night ', 'i dont want any more any more ', 'he said ', 'a', ' ', '.', '"', 'i told you to ', 'dobara mujhe call mat ', 'मेरा नंबर अपनी लिस्ट से ', 'మళ్ళీ నాకు కాల్ ', 'తే']) {
    time(part, 20_000);
    // Sixteen times the text: 16 times the time when linear, 256 times when quadratic. The floor takes the noise of a busy computer.
    expect(time(part, 320_000), part).toBeLessThan(Math.max(time(part, 20_000), 10) * 80);
  }
});

it('is quick with one long turn', () => {
  const turn = 'mere bhai ko kabhi bhi dobara call mat karna, stop calling me? use my wife number no wait '.repeat(30).slice(0, 2_000), start = performance.now();
  expect(callerOptsOut(turn)).toBe(false);
  expect(performance.now() - start).toBeLessThan(250);
});
