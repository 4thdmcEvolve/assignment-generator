// Assignment Generator API proxy — source-aware verify then generate
// © 2026 4THDMC | EVOLVE LLC. All Rights Reserved.
//
// SETUP IN VERCEL (Settings → Environment Variables):
//   ANTHROPIC_API_KEY = your rotated Anthropic API key
//   KV_REST_API_URL   = from Upstash dashboard
//   KV_REST_API_TOKEN = from Upstash dashboard
//
// ARCHITECTURE — source-aware pipeline with four input paths:
//
// 1. TRUSTED SOURCE (LPG or AG output):
//    Content already verified upstream — skip all verification, generate directly.
//
// 2. PREVIOUS ASSIGNMENT (toolkit-generated only):
//    Light single-pass check for anything that looks stale or incorrect,
//    then generate the new assignment type.
//
// 3. RUBRIC (any source):
//    Rubrics contain criteria and scoring levels, not verifiable claims.
//    Skip verification entirely, generate directly.
//
// 4. SHORT-FORM TYPES (Bell Ringer, Exit Ticket, Journal Prompt):
//    Classify first. Almost always returns "nothing to verify" — goes straight
//    to generation. If claims detected, runs a light check.
//
// 5. SCRATCH INPUT (all other types):
//    Predict the facts and problems this assignment needs → verify factual (web search) → verify computational
//    (two method-diverse passes) → generate pipeline, same as LPG and AG.
//
// Test/Quiz capped at 20 questions. Teacher selects count before generating.
// Human touchpoints: source selector, type selector, question count, factual checkbox.

import { loadSubscriber, limitMessage, countGeneration } from './_subscriber.js';
import { callAnthropic, mathPassed, CHECK_MODEL, WRITE_MODEL, CHECK_FAILED, WRITE_FAILED, claimsOf, factReport, cleanOutput, teacherNotes } from './_anthropic.js';
import { finishText } from './_review.js';

function getTypeInstructions(type, questionCount) {
  const map = {
    worksheet: `Create a WORKSHEET students will complete to practice the content. Include clear instructions, varied question types (multiple choice, short answer, fill-in-the-blank as appropriate), and a complete TEACHER ANSWER KEY section at the end.`,
    test: `Create a TEST / QUIZ with exactly ${questionCount} questions. Number each question clearly. Include a mix of question types appropriate for the content (multiple choice, short answer, true/false as appropriate). Include a complete TEACHER ANSWER KEY at the end.`,
    rubric: `Create a RUBRIC for evaluating student work on this topic. Include 4-6 criteria rows, 4 performance levels (Excellent/4, Proficient/3, Developing/2, Beginning/1), point values per criterion, and a total points line. Format clearly using plain text.`,
    project: `Create a PROJECT BRIEF students can follow independently. Include a clear overview, specific learning objectives, detailed requirements, a suggested timeline with milestones, submission instructions, and a grading breakdown.`,
    essay: `Create an ESSAY PROMPT with context and background, the actual essay question, requirements (length, format, source expectations), and the criteria teachers will use to evaluate it.`,
    lab: `Create a LAB REPORT template with objective, brief background, materials list, step-by-step procedure, data collection section with recording spaces, analysis questions, and a conclusion prompt.`,
    journal: `Create a JOURNAL PROMPT with the main reflective prompt, 2-3 guiding questions to help develop thinking, a length expectation, and a Name / Date line.`,
    bellringer: `Create a BELL RINGER warm-up activity designed for 5 minutes at the start of class. Include 2-3 focused questions or a brief task that activates prior knowledge or previews today's lesson. Keep it short and immediately usable.`,
    exitticket: `Create an EXIT TICKET with 2-4 focused check questions that assess whether students understood the key concept. Include a Name / Date line. Keep it to half a page or less.`,
  };
  return map[type] || 'Create an educational assignment appropriate for the content.';
}

function getOutputFormat(type, questionCount) {
  const map = {
    worksheet: `TITLE\nSTUDENT INFORMATION (Name / Date / Period)\nINSTRUCTIONS\n[Questions and Tasks]\nTEACHER ANSWER KEY`,
    test: `TITLE\nSTUDENT INFORMATION (Name / Date / Period / Score)\nINSTRUCTIONS\nQUESTIONS (numbered 1 through ${questionCount})\nTEACHER ANSWER KEY`,
    rubric: `TITLE\nASSIGNMENT DESCRIPTION\nCRITERIA TABLE (Criterion | Excellent 4 | Proficient 3 | Developing 2 | Beginning 1 | Points)\nTOTAL POINTS`,
    project: `TITLE\nOVERVIEW\nLEARNING OBJECTIVES\nREQUIREMENTS\nTIMELINE\nSUBMISSION INSTRUCTIONS\nGRADING BREAKDOWN`,
    essay: `TITLE\nCONTEXT\nPROMPT\nREQUIREMENTS\nEVALUATION CRITERIA`,
    lab: `TITLE\nOBJECTIVE\nBACKGROUND\nMATERIALS\nPROCEDURE\nDATA COLLECTION\nANALYSIS QUESTIONS\nCONCLUSION`,
    journal: `TITLE\nPROMPT\nGUIDING QUESTIONS\nLENGTH EXPECTATION\nName: ___________ Date: ___________`,
    bellringer: `BELL RINGER\nTopic: [topic]\nTime: 5 minutes\n[2-3 questions or brief task]`,
    exitticket: `EXIT TICKET\nTopic: [topic]\nName: ___________ Date: ___________\n[2-4 check questions]`,
  };
  return map[type] || 'TITLE\nINSTRUCTIONS\n[Content]';
}

const FACT_RULE = 'For real people, places, events, things and measurements, use only the facts confirmed above, with any corrections noted. Do not add other specific real-world facts, dates or statistics. Never copy the word FLAGGED, NUANCE or INCORRECT into the assignment.';
// The final number check recalculates every answer, so simple extra problems are safe.
const MATH_RULE = 'Use the verified problems above with their EXACT numbers. If the assignment needs more problems, write new ones with simple made-up numbers and work each answer out carefully.';
const MATH_RETRY = 'The problems above could not be confirmed two ways, so do not use them. Write simple textbook-style problems with easy numbers and work each answer out carefully.';

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: { message: 'Method not allowed' } });
  }

  const {
    toolkitPassword,
    source,
    assignmentType,
    questionCount,
    pastedContent,
    subject,
    grade,
    topic,
    extras,
    hasFactualContent,
  } = req.body || {};

  // ── SUBSCRIBER VALIDATION VIA REDIS ───────────────────────────────────
  const startedAt = Date.now();
  const sub = await loadSubscriber(toolkitPassword, 'asg');
  if (sub.error) {
    return res.status(sub.error.status).json({ error: { message: sub.error.message, code: sub.error.code } });
  }
  if (sub.remaining <= 0) {
    return res.status(429).json({ error: { message: limitMessage(sub), code: 'LIMIT_REACHED' } });
  }
  if (!process.env.ANTHROPIC_API_KEY) {
    return res.status(500).json({ error: { message: 'Server configuration error. Contact brandon@4thdmc.com.' } });
  }

  // ── INPUT VALIDATION ──────────────────────────────────────────────────
  if (!source || !assignmentType) {
    return res.status(400).json({ error: { message: 'Source and assignment type are required.' } });
  }

  if (source === 'scratch' && (!subject || !grade || !topic)) {
    return res.status(400).json({ error: { message: 'Subject, Grade Level, and Topic are required when starting from scratch.' } });
  }

  if (source !== 'scratch' && !pastedContent) {
    return res.status(400).json({ error: { message: 'Please paste your content before generating.' } });
  }

  const safeQuestionCount = ['5', '10', '15', '20'].includes(String(questionCount)) ? questionCount : '10';
  const SHORT_FORM = ['bellringer', 'exitticket', 'journal'];
  const contentForGen = source === 'scratch'
    ? `Subject: ${subject}\nGrade: ${grade}\nTopic: ${topic}\n${extras ? 'Extra notes: ' + extras : ''}`
    : pastedContent;

  const typeInstructions = getTypeInstructions(assignmentType, safeQuestionCount);
  const outputFormat = getOutputFormat(assignmentType, safeQuestionCount);

  let verificationBlock = '';
  let passAText = '';
  let factualNotes = '';
  let usageRule = '';
  let verificationType = 'none';
  let computationalPassed = null;
  let verificationRan = false;

  try {

    // ── PATH 1: TRUSTED SOURCE (LPG or AG) ──────────────────────────────
    if (source === 'lgp' || source === 'ag') {
      const sourceName = source === 'lgp' ? 'Lesson Plan Generator' : 'Activity Generator';
      verificationBlock = `Content sourced from the 4THDMC toolkit (${sourceName}). Verification was already completed when this content was originally generated. Use the content exactly as provided.`;
      usageRule = 'Use the provided content exactly as-is. Do not invent new facts, numbers, or examples beyond what is in the source material.';
      verificationType = 'trusted-source';

    // ── PATH 2: PREVIOUS ASSIGNMENT (toolkit-generated) ─────────────────
    } else if (source === 'previous') {
      verificationRan = true;
      const lightCheckPrompt = `Quickly scan this assignment for any factual claims or calculations that might be incorrect or outdated before creating a new version. Flag only specific items that look potentially wrong. If everything looks fine, say "CONTENT LOOKS CLEAN."

ASSIGNMENT:
${contentForGen}

Output: Either "CONTENT LOOKS CLEAN." or list specific flagged items, one per line.`;

      const lightCheck = await callAnthropic({
        model: CHECK_MODEL,
        maxTokens: 1000,
        prompt: lightCheckPrompt,
      });

      if (!lightCheck.ok) return res.status(502).json({ error: { message: CHECK_FAILED } });
      const lightResult = lightCheck.text;
      verificationBlock = /CONTENT LOOKS CLEAN/i.test(lightResult)
        ? 'Light check on previous toolkit assignment: content looks clean, no flags raised.'
        : `Light check flagged the following items for review:\n${lightResult}`;
      usageRule = 'Build the new assignment type from the provided content. Address any flagged items noted above.';
      verificationType = 'light-check';

    // ── PATH 3: RUBRIC — NO VERIFICATION NEEDED ─────────────────────────
    } else if (assignmentType === 'rubric') {
      verificationBlock = 'Rubric generation — criteria and scoring levels do not require factual or computational verification.';
      usageRule = 'Build clear, specific, fair rubric criteria appropriate for the assignment and grade level.';
      verificationType = 'none';

    // ── PATH 4: SHORT-FORM TYPES — CLASSIFY FIRST ───────────────────────
    } else if (SHORT_FORM.includes(assignmentType)) {
      const classifyPrompt = `Read this content and identify if it contains any specific factual claims or calculations that need verification. If yes, list them. If purely skills-based or open-ended with no verifiable claims, say "NOTHING TO VERIFY."

CONTENT:
${contentForGen}

Output: Either "NOTHING TO VERIFY" or list specific claims.`;

      const classResult = await callAnthropic({
        model: CHECK_MODEL,
        maxTokens: 1000,
        prompt: classifyPrompt,
      });

      if (!classResult.ok) return res.status(502).json({ error: { message: CHECK_FAILED } });
      const classification = classResult.text;

      if (/NOTHING TO VERIFY/i.test(classification)) {
        verificationBlock = 'No specific factual or computational claims detected for this short-form assignment type.';
        usageRule = 'Write a focused, grade-appropriate short-form assignment.';
        verificationType = hasFactualContent ? 'claims-unchecked' : 'none';
      } else {
        verificationBlock = `Claims noted: ${classification}. Use only well-established facts for this short-form assignment.`;
        usageRule = 'Stick to well-established, clearly accurate content. Avoid specific statistics or dates unless certain.';
        verificationType = 'claims-unchecked';
      }

    // ── PATH 5: SCRATCH — FULL PIPELINE ─────────────────────────────────
    } else {
      verificationRan = true;

      // The teacher often gives only a topic, so predict what the assignment will
      // need and check it first. Otherwise the writer adds facts nobody looked up.
      const classifyPrompt = `A teacher wants the classroom assignment described below. Before it is written, list the specific facts and worked problems it will need so they can be checked first — regardless of subject area.

ASSIGNMENT TYPE:
${typeInstructions}

DETAILS FROM THE TEACHER:
${contentForGen}${hasFactualContent ? '\n\nNOTE: The teacher asked for facts, dates, names and numbers to be verified. List the real-world facts this assignment should use, with their specific names, dates and values.' : ''}

Include every specific claim or number the teacher gave, plus the ones the assignment is likely to need. Classify each as exactly one of:
- FACTUAL: a real-world claim that could be looked up (historical event, scientific fact, named person, business or economic principle, statistic, real measurement). State it in full, with its value.
- COMPUTATIONAL: a specific problem that takes a calculation or formula, with its exact numbers (for example "a cyclist travels 45 km in 1.5 hours; find the speed")

List at most 8 FACTUAL and 6 COMPUTATIONAL items, choosing the ones the assignment most needs. If it is purely skills-based and needs neither, say "NOTHING TO VERIFY."

Output format, one line per item:
FACTUAL: [claim]
or
COMPUTATIONAL: [problem]
or just: NOTHING TO VERIFY`;

      const classResult = await callAnthropic({
        model: CHECK_MODEL,
        maxTokens: 1500,
        prompt: classifyPrompt,
      });

      if (!classResult.ok) return res.status(502).json({ error: { message: CHECK_FAILED } });
      const classification = classResult.text;
      const hasFactual = /FACTUAL:/i.test(classification);
      const hasComputational = /COMPUTATIONAL:/i.test(classification);

      if (!hasFactual && !hasComputational) {
        verificationBlock = 'No specific factual or computational claims detected in this content.';
        usageRule = 'Write naturally for this topic and grade level.';
        // Never say "no check was needed" when the teacher asked for one.
        verificationType = hasFactualContent ? 'claims-unchecked' : 'none';
      } else {
        let compNotes = '';

        // ── FACTUAL VERIFICATION ──────────────────────────────────────
        let factsFailed = false;
        const checkFacts = async () => {
          const factCheckPrompt = `The following are claims a classroom assignment will use. Verify each via web search.

Check EVERY claim, but report concisely: do NOT explain or describe claims that are simply confirmed accurate. Only give detail on claims that are INCORRECT or that need an important NUANCE a teacher should know before presenting to students.

CLAIMS TO VERIFY:
${claimsOf('FACTUAL', classification)}

CONTENT (for reference):
${contentForGen}

OUTPUT FORMAT — exactly this structure:
SUMMARY: [X] of [Y] claims confirmed accurate with no issues.

[Only include the section below if there is at least one flagged claim. If everything passed clean, end after the SUMMARY line.]

FLAGGED CLAIMS:
- [claim]: [INCORRECT or NUANCE] — [brief explanation and correction if needed]`;

          const factResult = await callAnthropic({
            model: CHECK_MODEL,
            maxTokens: 2500,
            prompt: factCheckPrompt,
            useWebSearch: true,
          });
          if (!factResult.ok) { factsFailed = true; return; }
          factualNotes = factReport(factResult.text);
        };

        // ── COMPUTATIONAL VERIFICATION (two method-diverse passes) ────
        const checkMath = async () => {
          const solvePrompt = `Solve each problem below, with brief working for each. Use its EXACT numbers.

PROBLEMS:
${claimsOf('COMPUTATIONAL', classification)}

DETAILS FROM THE TEACHER (if a number here differs, this one is right):
${contentForGen}

For each problem, output EXACTLY these four lines, in this order, with no line ever left blank:
Problem: [restate it with its EXACT original numbers]
Method used: [name the method]
Worked solution: [key steps only, two lines at most]
Answer: [the final numeric answer — this line is REQUIRED and must always contain the actual answer value]`;

          const passA = await callAnthropic({
            model: CHECK_MODEL,
            maxTokens: 4000,
            prompt: solvePrompt,
          });

          passAText = passA.ok ? passA.text : '';

          const verifyPrompt = `Below are solved problems with their answers. Independently verify each answer using a DIFFERENT method than was likely used originally — if factoring was used, verify by expanding; if substitution was used, verify by solving directly; if one formula was used, verify with an alternate formula or by working backward.

Do not re-check the same way. Use a genuinely different approach for each problem. State clearly whether each answer is CONFIRMED or INCORRECT.

SOLVED PROBLEMS TO VERIFY:
${passAText}

For each problem, output:
Problem: [restate it]
Verification method used: [different from original]
Verification work: [key steps only, two lines at most]
Result: CONFIRMED or INCORRECT (if incorrect, state the correct answer)`;

          const passB = await callAnthropic({
            model: CHECK_MODEL,
            maxTokens: 4000,
            prompt: verifyPrompt,
          });

          const passBText = passB.ok ? passB.text : '';
          computationalPassed = mathPassed(passA, passB);

          compNotes = computationalPassed
            ? `${passAText}\n\n--- Independently re-verified using a different method: ---\n${passBText}`
            : `Verification found a discrepancy and could not confirm all problems independently. Original work:\n${passAText}\n\nVerification attempt:\n${passBText}`;
        };

        // Both checks run at the same time to shorten the wait.
        await Promise.all([hasFactual && checkFacts(), hasComputational && checkMath()]);
        if (factsFailed) return res.status(502).json({ error: { message: CHECK_FAILED } });

        // ── SET VERIFICATION BLOCK AND USAGE RULES ───────────────────
        if (hasFactual && hasComputational) {
          verificationBlock = `FACTUAL CLAIMS — VERIFIED:\n${factualNotes}\n\nCOMPUTATIONAL CLAIMS — ${computationalPassed ? 'VERIFIED (two independent methods agree)' : 'COULD NOT BE FULLY VERIFIED'}:\n${compNotes}`;
          usageRule = computationalPassed
            ? `${FACT_RULE} ${MATH_RULE}`
            : `${FACT_RULE} ${MATH_RETRY}`;
          verificationType = 'both';
        } else if (hasFactual) {
          verificationBlock = factualNotes;
          usageRule = FACT_RULE;
          verificationType = 'facts';
        } else {
          verificationBlock = compNotes;
          usageRule = computationalPassed
            ? MATH_RULE
            : MATH_RETRY;
          verificationType = 'math';
        }
      }
    }

    // ── GENERATE THE ASSIGNMENT ────────────────────────────────────────
    const genPrompt = `You are an expert teacher creating a ready-to-use classroom assignment.

${typeInstructions}

CRITICAL RULES:
- Use PLAIN TEXT only. No markdown, no asterisks, no hashtags, no backticks.
- ${usageRule}
- Be specific to the content provided — not a generic template that could apply to any topic.
- Be concise but complete. Every section must be fully written. No placeholders.
- If this assignment includes a TEACHER ANSWER KEY, the answer key MUST be fully written. Never cut off mid-answer-key. Complete every single answer before ending your response.
- Do not stop early or leave any section incomplete under any circumstances.

CONTENT / LESSON DETAILS:
${contentForGen}

VERIFICATION RESULTS:
${verificationBlock}

OUTPUT FORMAT — use exactly these section headers in order:
${outputFormat}

Write the complete assignment now. Do not stop early or leave any section as a placeholder.`;

    const genResult = await callAnthropic({
      model: WRITE_MODEL,
      maxTokens: 7500,
      prompt: genPrompt,
    });

    if (!genResult.ok) return res.status(502).json({ error: { message: WRITE_FAILED } });

    // ── DECREMENT USAGE IN REDIS ───────────────────────────────────────

    const { text, mathCheck, readNote } = await finishText(cleanOutput(genResult.text), startedAt);
    const remaining = await countGeneration(sub);

    return res.status(200).json({
      text,
      mathCheck,
      verificationRan,
      verificationType,
      computationalPassed: assignmentType !== 'rubric' && !SHORT_FORM.includes(assignmentType) ? computationalPassed : null,
      verificationNotes: [readNote, teacherNotes(factualNotes, passAText) || verificationBlock].filter(Boolean).join('\n\n'),
      remaining,
      limit: sub.limit,
    });

  } catch (error) {
    return res.status(500).json({ error: { message: 'Proxy error: ' + error.message } });
  }
}
