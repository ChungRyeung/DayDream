import { test } from 'node:test'
import assert from 'node:assert/strict'
import { boardMatches, decisionMarkdown } from '../project-board.js'

const c={
  id:'card',title:'검색',kind:'ticket',stage:'done',decision:'사용자 설정',criteria:'파일 저장',
  body:'private memo',question:'private question',owner:'private owner',links:[{runId:'secret-run'}],
}
test('dependencies can reopen a resolved decision without altering its title or links',()=>{
  assert.equal(boardMatches({...c,ready:false},'done'),false)
  assert.equal(boardMatches({...c,ready:false},'blocked'),true)
  assert.equal(boardMatches({...c,ready:true},'done'),true)
  assert.equal(boardMatches(c,'here','other'),false)
  assert.equal(boardMatches(c,'here','secret-run','사용자'),true)
  assert.equal(boardMatches(c,'question'),true)
  assert.equal(boardMatches({...c,answer:'ok'},'question'),false)
  assert.equal(boardMatches({...c,stage:'dropped'},'question'),false)
})

test('markdown export includes only selected fields and treats markup as literal text',()=>{
  const output=decisionMarkdown({...c,title:'<img src="unsafe">\n![a](remote)'})
  assert.doesNotMatch(output,/private|secret-run/)
  assert.match(output,/사용자 설정/)
  assert.match(output,/파일 저장/)
  assert.match(output,/^    <img.*\n    !\[a\]/m)
})
