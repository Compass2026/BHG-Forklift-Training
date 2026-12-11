import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseBlogHero } from '../src/lib/mdx';
const hero={src:'/blog/images/training-aaaaaaaaaaaa.png',alt:'Training checklist',width:1536,height:1024,illustrative:true};
test('hero parser preserves approved fields and legacy absence',()=>{
  assert.deepEqual(parseBlogHero(hero),hero);
  assert.equal(parseBlogHero(undefined),undefined);
});
test('hero parser rejects remote sources, traversal, missing alt and invalid dimensions',()=>{
  for(const bad of [{src:'https://example.com/image.png'},{src:'/blog/images/../image.png'},{alt:' '},{width:0},{height:1.5},{illustrative:'false'}])
    assert.throws(()=>parseBlogHero({...hero,...bad}),/Invalid blog hero/);
});
