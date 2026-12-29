export function questionAnswerValues(answer) {
  if (Array.isArray(answer)) return answer.flatMap(questionAnswerValues).filter(value => value !== '')
  if (typeof answer === 'string') return answer === '' ? [] : [answer]
  return []
}
