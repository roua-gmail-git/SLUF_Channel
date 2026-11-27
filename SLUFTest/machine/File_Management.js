const fs = require('fs');

const readline = require('readline');

/**
 * @brief File
 *
 * This class creates a txt File object and append content to it
 *
 * @param name: name of the file 
 * 
 * @return file
 */
class File{
	    constructor(ordner,name,create=true){
	        this.name=name
	        this.path= './Files/'+ordner+'/' + this.name + '.txt'
	        this.pending_append_chunks = []
	        this.pending_append_index = 0
	        this.pending_flush_callbacks = []
	        this.pending_file_operations = 0
	        this.pending_idle_callbacks = []
	        this.flush_in_progress = false
	        this.rewrite_in_progress = false
	        this.rewrite_queue = Promise.resolve()
	        this.excluded_lines = new Set()
	        this.write_stream = undefined
	        if(create==true){this.create_File()}
        
        
    }
    create_File(){ //create a txt file 
        this.close_write_stream()
        fs.writeFileSync(this.path, '')
        return undefined


	    }
	    append_to_file(content,flag=true,name='',callback){ // append the content to the file
	        if(flag == true){
	            const line = name + content
	            if(this.should_exclude_line(line) === true){
	              if(typeof callback === 'function'){
	                setImmediate(callback)
	              }
	              return
	            }
	            this.pending_append_chunks.push(line + '\n')
	            if(typeof callback === 'function'){
	              this.pending_flush_callbacks.push(callback)
	            }
	            this.flush_pending_appends()
	        }
	    }
	    exclusion_variants(line){
	      const normalized_line = String(line ?? '').replace(/\r?\n$/, '')
	      const json_start = normalized_line.indexOf('{')
	      const json_line = json_start === -1 ? normalized_line : normalized_line.slice(json_start)
	      const variants = new Set([
	        normalized_line,
	        json_line,
	        'Transaction: ' + json_line,
	        'ACK: ' + json_line
	      ])
	      return variants
	    }
	    should_exclude_line(line){
	      if(this.excluded_lines.size === 0){
	        return false
	      }
	      for(const variant of this.exclusion_variants(line)){
	        if(this.excluded_lines.has(variant) === true){
	          return true
	        }
	      }
	      return false
	    }
	    async exclude_lines(lines){
	      if(Array.isArray(lines) === false || lines.length === 0){
	        return 0
	      }
	      const added_count = this.add_exclusion_lines(lines)
	      if(added_count === 0){
	        return 0
	      }
	      this.rewrite_queue = this.rewrite_queue
	        .catch(() => {})
	        .then(() => this.rewrite_file_excluding_lines())
	      await this.rewrite_queue
	      return added_count
	    }
	    add_exclusion_lines(lines){
	      if(Array.isArray(lines) === false || lines.length === 0){
	        return 0
	      }
	      let added_count = 0
	      for(const line of lines){
	        for(const variant of this.exclusion_variants(line)){
	          if(this.excluded_lines.has(variant) === false){
	            this.excluded_lines.add(variant)
	            added_count += 1
	          }
	        }
	      }
	      return added_count
	    }
	    async rewrite_file_excluding_lines(){
	      await this.finalize_for_read()
	      if(fs.existsSync(this.path) === false){
	        return
	      }
	      this.rewrite_in_progress = true
	      const tmp_path = this.path + '.exclude-' + process.pid + '-' + Date.now() + '.tmp'
	      const read_stream = fs.createReadStream(this.path, {encoding: 'utf8'})
	      const reader = readline.createInterface({
	        input: read_stream,
	        crlfDelay: Infinity
	      })
	      const write_stream = fs.createWriteStream(tmp_path, {encoding: 'utf8'})
	      try{
	        for await (const line of reader){
	          if(line === '' || this.should_exclude_line(line) === false){
	            if(write_stream.write(line + '\n') === false){
	              await new Promise((resolve) => write_stream.once('drain', resolve))
	            }
	          }
	        }
	        await new Promise((resolve, reject) => {
	          write_stream.once('error', reject)
	          write_stream.end(resolve)
	        })
	        await fs.promises.rename(tmp_path, this.path)
	      }catch(error){
	        write_stream.destroy()
	        try{
	          await fs.promises.unlink(tmp_path)
	        }catch(unlink_error){
	        }
	        throw error
	      }finally{
	        this.rewrite_in_progress = false
	        this.flush_pending_appends()
	      }
	    }
	    ensure_write_stream(){
      if(
        this.write_stream == undefined ||
        this.write_stream.destroyed === true ||
        this.write_stream.writableEnded === true
      ){
        this.write_stream = fs.createWriteStream(this.path, { flags: 'a' });
        this.write_stream.on('error', (err) => {
          console.error('error writing file stream', this.path, err.message);
        });
      }
    }
    has_pending_appends(){
      return this.pending_append_index < this.pending_append_chunks.length
    }
    compact_pending_appends(){
      if(this.pending_append_index === 0){
        return
      }
      if(this.pending_append_index >= this.pending_append_chunks.length){
        this.pending_append_chunks = []
        this.pending_append_index = 0
        return
      }
      if(this.pending_append_index > 1024){
        this.pending_append_chunks = this.pending_append_chunks.slice(this.pending_append_index)
        this.pending_append_index = 0
      }
    }
	    flush_pending_appends(callback){
	      if(typeof callback === 'function'){
	        this.pending_flush_callbacks.push(callback)
	      }
	      if(this.rewrite_in_progress === true){
	        return
	      }
	      if(this.flush_in_progress === true){
	        return
      }
      if(this.has_pending_appends() === false){
        this.compact_pending_appends()
        this.run_flush_callbacks()
        return
      }
      this.flush_in_progress = true
      this.ensure_write_stream()
      const flush_next = () => {
        if(this.has_pending_appends() === false){
          this.compact_pending_appends()
          this.flush_in_progress = false
          this.run_flush_callbacks()
          this.run_idle_callbacks_if_ready()
          return
        }
        const chunk = this.pending_append_chunks[this.pending_append_index]
        this.pending_append_index += 1
        this.compact_pending_appends()
        this.write_stream.write(chunk, () => {
          setImmediate(flush_next)
        })
      }
      flush_next()
    }
    run_flush_callbacks(){
      if(this.pending_flush_callbacks.length === 0){
        return
      }
      const callbacks = this.pending_flush_callbacks
      this.pending_flush_callbacks = []
      callbacks.forEach((cb) => {
        try{
          cb()
        }catch(error){
        }
      })
    }
    begin_pending_operation(){
      this.pending_file_operations += 1
      let released = false
      return () => {
        if(released === true){
          return
        }
        released = true
        this.pending_file_operations -= 1
        this.run_idle_callbacks_if_ready()
      }
    }
    run_idle_callbacks_if_ready(){
      if(
        this.pending_file_operations !== 0 ||
        this.flush_in_progress === true ||
        this.rewrite_in_progress === true ||
        this.has_pending_appends() === true ||
        this.pending_idle_callbacks.length === 0
      ){
        return
      }
      const callbacks = this.pending_idle_callbacks
      this.pending_idle_callbacks = []
      callbacks.forEach((cb) => {
        try{
          cb()
        }catch(error){
        }
      })
    }
    close_write_stream(){
      const stream = this.write_stream
      if(stream == undefined || stream.destroyed === true || stream.writableEnded === true){
        this.write_stream = undefined
        return Promise.resolve()
      }
      this.write_stream = undefined
      return new Promise((resolve) => {
        stream.once('error', () => resolve())
        stream.end(() => resolve())
      })
    }
    wait_for_flush(){
      return new Promise((resolve) => {
        let resolved = false
        const resolve_when_idle = () => {
          if(
            this.pending_file_operations === 0 &&
            this.flush_in_progress === false &&
            this.rewrite_in_progress === false &&
            this.has_pending_appends() === false
          ){
            if(resolved === true){
              return
            }
            resolved = true
            resolve()
            return
          }
          this.pending_idle_callbacks.push(resolve_when_idle)
        }
        this.flush_pending_appends(resolve_when_idle)
      })
    }
    async finalize_for_read(){
      await this.wait_for_flush()
      await this.close_write_stream()
    }
    delete_file(path){
        fs.unlink(path, (err) => {
            if (err) {
              console.error('file not Found');
            } else {
              /* false && console.log('File is deleted.'); */ 
            }
          });
    }
    async copyFileObject(mergedFile,eventEmitter){
      await this.finalize_for_read()
      await fs.promises.copyFile(this.path, mergedFile.path)
      eventEmitter.emit('FileCopied',(mergedFile))
      
    }
      
    async copyTempFile(oldpath,eventEmitter){
        await this.finalize_for_read()
        try{
          await fs.promises.rename(oldpath, this.path)
        }catch(error){
          if(error.code !== 'EXDEV'){
            throw error
          }
          await fs.promises.copyFile(oldpath, this.path)
          await fs.promises.unlink(oldpath)
        }
        eventEmitter.emit('FileCopied',(oldpath))
        
      }

    control_size(oldpath,newpath,eventEmitter,file){
      var old_filesize = fs.statSync(oldpath).size;
      var timer =setInterval(() => {
        var new_filesize = fs.statSync(newpath).size;
        if(new_filesize == old_filesize){
          clearInterval(timer)
          /* false && console.log('emitted\n') */
          eventEmitter.emit('FileCopied',(file))

        }
      }, 1);
    }
	    closeFiles(closePath,filehashPath, filehash,metadata_hash){
		      this.finalize_for_read().then(() => {
		        const masterfilewriteStream = fs.createWriteStream(closePath + this.name+'.txt', {flags : 'a'});
		        const masterFilereadStream = fs.createReadStream(this.path);
		        fs.writeFileSync(filehashPath + this.name+'.txt', String(filehash))
		        masterfilewriteStream.write(metadata_hash+'\n')
		        masterFilereadStream.pipe(masterfilewriteStream)
        masterfilewriteStream.on('error', (err) => {
          console.error('Error writing to the destination file:', err);
        });
        
        // Log completion when the writing is done
        masterfilewriteStream.on('finish', () => {
          /* false && console.log('File has been successfully copied.\n\n'); */
        });
      })
    }
    
    
    
}
module.exports= File
